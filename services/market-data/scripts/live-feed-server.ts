import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(__dirname, '../../../.env') }); // root .env — see .env.example
import * as http from 'node:http';
import WebSocket = require('ws');
import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DhanCredential,
  DhanMarketFeed,
  DhanUpstreamError,
  LastPriceStore,
  MarketTick,
  RateLimitBreaker,
  UpstreamGuard,
  WebSocketLike,
  classifyDhanFault,
  decideDegradedChain,
  describeDegradedChain,
  isBrokerAddressable,
  isValidPrice,
  isVenueOpen,
  parseScripMaster,
  readEnvFile,
  toQuoteView,
  venueForExchangeSegment,
  type PriceSource,
  type ResolvedCredential,
  type ScripMasterRow,
} from '@tradew/market-data';
import {
  describeExpiryResolution,
  liveExpiries,
  normaliseExpiry,
  resolveActiveExpiry,
  tradingDateIso,
  type ExpiryResolution,
} from '@tradew/types';
// The at-rest format for BrokerCredential.accessToken. Owned by the package that
// owns the schema, so this process and services/api cannot drift into
// incompatible envelopes. Static, not dynamic like the Prisma import below: it
// is a pure crypto module with no database dependency, so importing it costs
// nothing on a machine that runs this bridge without Postgres.
import { decryptCredential } from '@tradew/database';

/**
 * Standalone live-quote server — deliberately outside services/api and
 * services/market-data's NestJS/Prisma apps.
 *
 * Purpose: prove and demo that DHAN_ACCESS_TOKEN/DHAN_CLIENT_ID deliver real
 * ticks end-to-end into the browser, without waiting on Postgres (unavailable
 * on this machine) or the auth-gated `/market-data/*` routes on services/api.
 * Not a replacement for the Phase 4 pipeline in
 * docs/product-architecture/DHAN-MARKET-DATA-INTEGRATION.md (no persistence,
 * no reconciliation, no Candle/Quote writes) — a read-only bridge from the
 * already-working DhanMarketFeed client to the dashboard.
 */

const PORT = Number(process.env.DHAN_LIVE_PORT || 4600);

/**
 * Browser origins allowed to read this server cross-origin.
 *
 * Sourced from FRONTEND_URL (comma-separated, same convention as services/api's
 * CORS config) so there is one place that lists the app's origins. Any
 * localhost/127.0.0.1 port is additionally accepted OUTSIDE production, because
 * the web dev server takes whatever port is free and a fixed list would break
 * on every restart.
 *
 * An origin that is not listed simply gets no CORS header — the request still
 * succeeds for non-browser callers, which is the correct behaviour for a
 * read-only public data server: CORS is a browser-side read restriction, not an
 * access control, and pretending otherwise would be security theatre. The real
 * boundary for this process is that it is bound to localhost and reachable
 * publicly only through the web origin's explicit `/feed` route allowlist
 * (apps/web/feed-proxy-routes.mjs).
 */
const ALLOWED_ORIGINS = (process.env.FRONTEND_URL || 'http://localhost:3000')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isAllowedFeedOrigin(origin: string): boolean {
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (process.env.NODE_ENV === 'production') return false;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) || origin.endsWith('.trycloudflare.com');
}

/**
 * Where the Dhan access token comes from.
 *
 * Preferred source is the `BrokerCredential` row written by the API's
 * app-key consent flow (services/api/src/broker/dhan-auth.service.ts), so a
 * daily renewal is a click in the UI rather than an edit to
 * services/market-data/.env plus a restart of this process.
 *
 * `DHAN_ACCESS_TOKEN` remains the fallback, for two reasons: this bridge is
 * documented above as running without Postgres, and a machine that has never
 * run the consent flow must keep working exactly as before. The Prisma import
 * is therefore dynamic — no database, no crash, just the env value.
 *
 * Note this changes only WHERE the token is read, not how long it lasts. Dhan
 * caps every access token at 24 hours (SEBI rule on API access management), so
 * the app key removes the file edit, not the daily renewal.
 *
 * ── 2026-08-17: WHY THIS IS NO LONGER A MODULE-LEVEL `let` ────────────────
 *
 * It used to be `let DHAN_TOKEN`, assigned once by a `resolveDhanToken()` call
 * at the top of `main()`. Because Dhan's 24h cap is a regulatory ceiling, a
 * process that reads the token once and runs longer than a day is GUARANTEED to
 * end up holding a dead credential — and there was no path from "Dhan is
 * refusing me" back to "read the token again".
 *
 * That is exactly what happened: 18.4h uptime, a token renewed in `.env` 20
 * minutes earlier, api and sentinel both restarted and working, and this bridge
 * still presenting yesterday's token — answering every Sentinel observation
 * with an empty candle array that Sentinel reported to the user as "no real
 * market data available for NIFTY".
 *
 * `DhanCredential` makes the token re-resolvable: rejected once, re-read from
 * source on the next use. See its header for the concurrency conditions.
 */
const ENV_PATH = resolve(__dirname, '../../../.env');

const dhanCredential = new DhanCredential({
  resolve: resolveDhanCredential,
  log: (message) => console.log(message),
});

/**
 * Read the current best credential: the operator-designated DB row if there is
 * one, otherwise `DHAN_ACCESS_TOKEN`.
 *
 * Called on first use AND after every rejection, so it must genuinely re-read
 * both sources. Note `readEnvFile` rather than `process.env`: this process's
 * `process.env` is a snapshot taken at boot, and dotenv would not have
 * overwritten an already-set variable anyway — so the renewed token an operator
 * just wrote to `.env` is only visible by reading the file. That distinction is
 * the whole difference between recovering automatically and needing a restart.
 */
async function resolveDhanCredential(): Promise<ResolvedCredential | null> {
  try {
    const { PrismaClient } = (await import('@prisma/client')) as typeof import('@prisma/client');
    const prisma = new PrismaClient();
    try {
      // SECURITY: reads only the credential explicitly designated
      // `isFeedDefault`, never "the row for this provider".
      //
      // BrokerCredential used to be a single global row, so `provider: 'dhan'`
      // identified it unambiguously. Credentials are now per-user
      // ((provider, userId), see 20260729020000_broker_credential_ownership), so
      // that query would resolve to "whichever user's row came back first" —
      // meaning any user who linked their own broker account could end up
      // powering the shared public feed as a side effect. The designation is an
      // operator action (POST /broker/dhan/admin/feed-default/:userId, gated by
      // ADMIN_API_TOKEN) and is unique per provider by a partial index.
      //
      // No designation set is a normal, expected state: it falls through to
      // DHAN_ACCESS_TOKEN below, exactly as an empty table always did.
      const row = await prisma.brokerCredential.findFirst({
        where: { provider: 'dhan', isFeedDefault: true },
      });
      // An expired stored token is worse than the env one: it is guaranteed to
      // fail on first use, so skip it rather than prefer it for being newer.
      if (row?.accessToken && (!row.expiresAt || row.expiresAt.getTime() > Date.now())) {
        // THE DECRYPTION BOUNDARY for this process.
        //
        // The column is AES-256-GCM ciphertext as of 2026-08-20 — it used to be
        // plaintext, so a stolen database or backup was a working brokerage
        // credential for every linked user. `decryptCredential` is the ONLY
        // place in this file that turns it back into a token, and it happens
        // here rather than at startup so the plaintext lives for as short a span
        // as the design allows.
        //
        // The ciphertext is bound to (provider, userId) as associated data, so
        // this open fails if the row was assembled from someone else's
        // ciphertext — which is the point of passing `row.userId` rather than a
        // constant.
        const opened = decryptCredential(row.accessToken, {
          provider: 'dhan',
          userId: row.userId,
        });

        if (opened.kind === 'decrypted') {
          return {
            accessToken: opened.accessToken,
            source: 'db',
            expiresAt: row.expiresAt,
            detail: `db:${row.source ?? 'unknown'}`,
          };
        }

        if (opened.kind === 'legacy-plaintext') {
          // A row written before encryption shipped. Honoured, so deploying the
          // encrypting build never takes the feed down — and warned loudly,
          // because a half-migrated database that stays quiet is one nobody
          // finishes migrating.
          console.warn(
            '[dhan] SECURITY: the feed credential is stored UNENCRYPTED at rest. ' +
              'Run `npm run credential:migrate -w @tradew/database` to seal it.',
          );
          return {
            accessToken: opened.accessToken,
            source: 'db',
            expiresAt: row.expiresAt,
            detail: `db:${row.source ?? 'unknown'}:plaintext`,
          };
        }

        // Wrong key, rotated-out key, or a tampered row. Never hand a garbage
        // value to Dhan — fall through to DHAN_ACCESS_TOKEN, which is the same
        // path an expired token takes. `code` is a stable enum, never material.
        console.warn(
          `[dhan] stored credential could not be decrypted (${opened.code}) — falling back to DHAN_ACCESS_TOKEN`,
        );
      } else if (row) {
        console.warn('[dhan] stored token has expired — falling back to DHAN_ACCESS_TOKEN');
      }
    } finally {
      await prisma.$disconnect();
    }
  } catch (err) {
    console.warn(`[dhan] BrokerCredential unavailable (${err instanceof Error ? err.message : String(err)}) — using DHAN_ACCESS_TOKEN`);
  }
  // The FILE, not process.env — see the docstring above. `process.env` is kept
  // as a second fallback for deployments that set the variable directly and
  // ship no `.env` at all (containers, systemd).
  const fromFile = readEnvFile(ENV_PATH, readFileSync)['DHAN_ACCESS_TOKEN'];
  const accessToken = fromFile || process.env.DHAN_ACCESS_TOKEN || '';
  if (!accessToken) return null;
  return {
    accessToken,
    source: 'env',
    // Dhan states no expiry on a raw token, and inventing one would make a
    // working credential look dead. The 24h cap is enforced by Dhan refusing
    // it, which `invalidate()` now handles.
    expiresAt: null,
    detail: fromFile ? `env:${ENV_PATH}` : 'env:process',
  };
}

type InstrumentMeta = { symbol: string; displayName: string; securityId: string; exchangeSegment: 'IDX_I' | 'NSE_EQ' | 'MCX_COMM' };

// Security ids confirmed against Dhan's own published scrip master
// (api-scrip-master.csv, IDX_I rows; MIDCPNIFTY re-confirmed 2026-12-10).
// Indices are a small, stable set (no roll-forward, no renames) so this stays
// hardcoded — everything else below is resolved live from the scrip master at
// boot. Hardcoded rather than resolved deliberately: the headline strip is the
// one group that must still appear if the master fetch degrades.
const INDEX_INSTRUMENTS: InstrumentMeta[] = [
  { symbol: 'NIFTY', displayName: 'Nifty 50', securityId: '13', exchangeSegment: 'IDX_I' },
  { symbol: 'BANKNIFTY', displayName: 'Nifty Bank', securityId: '25', exchangeSegment: 'IDX_I' },
  { symbol: 'FINNIFTY', displayName: 'Fin Nifty', securityId: '27', exchangeSegment: 'IDX_I' },
  // Nifty Midcap Select. Already a first-class symbol everywhere ELSE in the
  // product — DASHBOARD_INDEX_SYMBOLS, DEFAULT_ALLOWED_SYMBOLS for paper
  // execution, the option-chain lot-size and strike-step tables, the search
  // catalog — and it was the one of those five the feed did not carry, so
  // `MarketPriceService.getPrice` answered a MIDCPNIFTY spot order with
  // "No live quote for MIDCPNIFTY right now" while the ticker showed it a
  // hardcoded 13,120.50. Its OPTIONS were never affected: those price from
  // /optionchain, which resolves any underlying from the full scrip master.
  { symbol: 'MIDCPNIFTY', displayName: 'Midcap Select', securityId: '442', exchangeSegment: 'IDX_I' },
  { symbol: 'SENSEX', displayName: 'BSE Sensex', securityId: '51', exchangeSegment: 'IDX_I' },
  { symbol: 'INDIAVIX', displayName: 'India VIX', securityId: '21', exchangeSegment: 'IDX_I' },
];

/**
 * The NSE sectoral indices, streamed as their own group.
 *
 * ── WHY A SEPARATE GROUP AND NOT MORE `INDEX_INSTRUMENTS` ──────────────────
 *
 * `indices` is consumed as "the headline index strip" by a dozen surfaces —
 * the scrolling Ticker, IndexOverview, DashboardHero, MarketsWorkspace,
 * ChartPanel — and, in services/api, by `market-price.service`, which prices
 * ORDERS from it. Appending nine sector indices there would silently push
 * NIFTY METAL into the ticker and into the order-pricing map, which is a
 * change nobody asked for in either place. A new group is additive: a surface
 * sees sector rows only by asking for them.
 *
 * `BANKNIFTY` is deliberately ABSENT from this list even though Banking is one
 * of the nine tiles. It is already tracked as a headline index, and a second
 * entry would mean a second websocket subscription and a second copy of the
 * same quote under a different key. `snapshot()` lends the existing index quote
 * to the sectors group instead — one subscription, shown in two places.
 *
 * Dhan's own IDX_I trading symbols (verified against api-scrip-master.csv,
 * 2026-12-09); security ids are resolved live from the master at boot rather
 * than hardcoded, so a re-numbered index does not need a code change.
 *
 * These carry Dhan's REAL display name on the wire ("Nifty IT", "NIFTY PSU
 * Bank"), not a shortened tile caption. The /news grid is three across and
 * wants "IT"; the scrolling ticker sits them beside "Nifty 50" and wants
 * "Nifty IT". Shortening here would have served the first surface and made the
 * second read as a bare "IT" with no indication of what it is — so the short
 * form is derived by whichever client needs it, and the feed states the
 * instrument's actual name.
 */
const SECTOR_INDEX_SYMBOLS: string[] = [
  'NIFTYIT',
  'NIFTY FMCG',
  'NIFTY PHARMA',
  'NIFTY AUTO',
  'NIFTY METAL',
  'NIFTY REALTY',
  'NIFTY MEDIA',
  'NIFTY PSU BANK',
];

/** The headline index that doubles as the Banking sector tile. */
const BANKING_SECTOR_INDEX = 'BANKNIFTY';

/**
 * The NSE F&O-eligible stock universe — same list (and source: NSE's
 * `NSE_FO_SosScheme.csv` strike-scheme export) as
 * `apps/web/src/lib/mock/foUniverse.ts`. Duplicated rather than imported:
 * this service is deliberately isolated from apps/* (see the module
 * docstring on `FO_STOCK_UNIVERSE` — "Never reached by apps/*" holds in the
 * other direction too, this workspace has no path into apps/web). Symbols
 * only — display names and security ids are resolved live below, so a stock
 * renamed on the exchange (as Tata Motors and Zomato both were, see the
 * aliases below) only needs updating in one direction, not kept in sync.
 */
const FO_STOCK_SYMBOLS = [
  '360ONE', 'ABB', 'ABCAPITAL', 'ADANIENSOL', 'ADANIENT', 'ADANIGREEN', 'ADANIPORTS', 'ADANIPOWER', 'ALKEM', 'AMBER',
  'AMBUJACEM', 'ANGELONE', 'APLAPOLLO', 'APOLLOHOSP', 'ASHOKLEY', 'ASIANPAINT', 'ASTRAL', 'AUBANK', 'AUROPHARMA', 'AXISBANK',
  'BAJAJ-AUTO', 'BAJAJFINSV', 'BAJAJHLDNG', 'BAJFINANCE', 'BANDHANBNK', 'BANKBARODA', 'BANKINDIA', 'BDL', 'BEL', 'BHARATFORG',
  'BHARTIARTL', 'BHEL', 'BIOCON', 'BLUESTARCO', 'BOSCHLTD', 'BPCL', 'BRITANNIA', 'BSE', 'CAMS', 'CANBK',
  'CDSL', 'CGPOWER', 'CHOLAFIN', 'CIPLA', 'COALINDIA', 'COCHINSHIP', 'COFORGE', 'COLPAL', 'CONCOR', 'CROMPTON',
  'CUMMINSIND', 'DABUR', 'DALBHARAT', 'DELHIVERY', 'DIVISLAB', 'DIXON', 'DLF', 'DMART', 'DRREDDY', 'EICHERMOT',
  'ETERNAL', 'EXIDEIND', 'FEDERALBNK', 'FORCEMOT', 'FORTIS', 'GAIL', 'GLENMARK', 'GMRAIRPORT', 'GODFRYPHLP', 'GODREJCP',
  'GODREJPROP', 'GRASIM', 'GVT&D', 'HAL', 'HAVELLS', 'HCLTECH', 'HDFCAMC', 'HDFCBANK', 'HDFCLIFE', 'HEROMOTOCO',
  'HINDALCO', 'HINDPETRO', 'HINDUNILVR', 'HINDZINC', 'HYUNDAI', 'ICICIBANK', 'ICICIGI', 'ICICIPRULI', 'IDEA', 'IDFCFIRSTB',
  'IEX', 'INDHOTEL', 'INDIANB', 'INDIGO', 'INDUSINDBK', 'INDUSTOWER', 'INFY', 'INOXWIND', 'IOC', 'IREDA',
  'IRFC', 'ITC', 'JINDALSTEL', 'JIOFIN', 'JSWENERGY', 'JSWSTEEL', 'JUBLFOOD', 'KALYANKJIL', 'KAYNES', 'KEI',
  'KFINTECH', 'KOTAKBANK', 'KPITTECH', 'LAURUSLABS', 'LICHSGFIN', 'LICI', 'LODHA', 'LT', 'LTF', 'LTM',
  'LUPIN', 'M&M', 'MANAPPURAM', 'MANKIND', 'MARICO', 'MARUTI', 'MAXHEALTH', 'MAZDOCK', 'MCX', 'MFSL',
  'MOTHERSON', 'MOTILALOFS', 'MPHASIS', 'MUTHOOTFIN', 'NAM-INDIA', 'NATIONALUM', 'NAUKRI', 'NBCC', 'NESTLEIND', 'NHPC',
  'NMDC', 'NTPC', 'NUVAMA', 'NYKAA', 'OBEROIRLTY', 'OFSS', 'OIL', 'ONGC', 'PAGEIND', 'PATANJALI',
  'PAYTM', 'PERSISTENT', 'PETRONET', 'PFC', 'PGEL', 'PHOENIXLTD', 'PIDILITIND', 'PIIND', 'PNB', 'PNBHOUSING',
  'POLICYBZR', 'POLYCAB', 'POWERGRID', 'POWERINDIA', 'PREMIERENE', 'PRESTIGE', 'RADICO', 'RBLBANK', 'RECLTD', 'RELIANCE',
  'RVNL', 'SAIL', 'SBICARD', 'SBILIFE', 'SBIN', 'SHREECEM', 'SHRIRAMFIN', 'SIEMENS', 'SOLARINDS', 'SONACOMS',
  'SRF', 'SUNPHARMA', 'SUPREMEIND', 'SUZLON', 'SWIGGY', 'TATACONSUM', 'TATAELXSI', 'TATAPOWER', 'TATASTEEL', 'TCS',
  'TECHM', 'TIINDIA', 'TITAN', 'TMPV', 'TORNTPHARM', 'TRENT', 'TVSMOTOR', 'ULTRACEMCO', 'UNIONBANK', 'UNITDSPR',
  'UNOMINDA', 'UPL', 'VBL', 'VEDL', 'VMM', 'VOLTAS', 'WAAREEENER', 'WIPRO', 'YESBANK', 'ZYDUSLIFE',
];

/**
 * Legacy dashboard symbol -> real current Dhan trading symbol. Two of the
 * F&O universe's real names are corporate-action renames the older dashboard
 * mock data (lib/mock/market.ts WATCHLIST/TOP_GAINERS/SECTOR_STOCKS) still
 * addresses under the pre-rename symbol: Tata Motors demerged into Tata
 * Motors Passenger Vehicles (TMPV, already in FO_STOCK_SYMBOLS) and Tata
 * Motors Limited — commercial vehicles (TMCV, not F&O-eligible under that
 * name so not in the list above); Zomato renamed to Eternal (ETERNAL,
 * already in FO_STOCK_SYMBOLS). Resolving both keeps the dashboard's older
 * symbol keys live without renaming them everywhere they're used.
 */
const LEGACY_STOCK_ALIASES: Array<{ symbol: string; displayName: string; dhanTradingSymbol: string }> = [
  { symbol: 'TATAMOTORS', displayName: 'Tata Motors', dhanTradingSymbol: 'TMCV' },
  { symbol: 'ZOMATO', displayName: 'Eternal (Zomato)', dhanTradingSymbol: 'ETERNAL' },
];

/** MCX front-month contracts to track, one per underlying. Resolved to a
 *  concrete security id at boot (see `resolveCommodityInstruments`) — no
 *  more hand-maintained, silently-expiring security ids. */
const COMMODITY_UNDERLYINGS: Array<{ symbol: string; displayName: string }> = [
  { symbol: 'GOLD', displayName: 'Gold' },
  // GOLDTEN is here for one reason: GOLD's trading unit is 1 kg, quoted per
  // 10 g, so a single lot is ~100x the quoted price — on the order of a crore
  // of notional. No paper wallet in this system can hold one, and the sizer
  // correctly returns zero lots, which is indistinguishable from "found no
  // setup". GOLDTEN is the same metal at 10 g, so its lot is a hundredth of
  // GOLD's and roughly a tenth of GOLDM's.
  //
  // Safe to add before anyone can confirm Dhan's exact `symbolName`: an
  // unresolved underlying logs `no unexpired FUTCOM contract found` and is
  // skipped, and the `resolved N/M commodities` line below counts it. Nothing
  // fabricates an id, and nothing downstream sees a symbol with no feed —
  // which is why the spec entry stays `tradeable: false` until that log is
  // read.
  { symbol: 'GOLDTEN', displayName: 'Gold Ten' },
  { symbol: 'SILVER', displayName: 'Silver' },
  { symbol: 'CRUDEOIL', displayName: 'Crude Oil' },
  { symbol: 'NATURALGAS', displayName: 'Natural Gas' },
  { symbol: 'COPPER', displayName: 'Copper' },
];

// ---------------------------------------------------------------------------
// Scrip master — resolves real Dhan security ids for stocks/ETFs/commodities
// at boot, replacing hand-typed ids that silently go stale (renames,
// monthly futures rollovers). Pure download + parse, no DB (see
// packages/market-data/src/providers/dhan/dhan-scrip-master.ts) — the same
// parser services/market-data's `scrip:sync` CLI uses against Postgres, used
// here read-only and in-memory instead.
// ---------------------------------------------------------------------------

const SCRIP_MASTER_URL = 'https://images.dhan.co/api-data/api-scrip-master.csv';
const CASH_SERIES = ['EQ', 'BE'];

interface ResolvedUniverse {
  stocks: InstrumentMeta[];
  etfs: InstrumentMeta[];
  commodities: InstrumentMeta[];
  /** The NSE sectoral indices (see SECTOR_INDEX_SYMBOLS), resolved from the
   *  master, carrying Dhan's own display name. */
  sectors: InstrumentMeta[];
  /** Every NSE index / equity row from the master, keyed by trading symbol —
   *  the full market, not the curated live-feed subset below. Used to
   *  resolve option-chain underlyings for ANY symbol dynamically (see
   *  `resolveOptionUnderlying` in main()), not just the ones this bridge
   *  happens to stream live ticks for. */
  indexBySymbol: Map<string, ScripMasterRow>;
  equityBySymbol: Map<string, ScripMasterRow>;
  /** ETF and resolved front-month commodity rows, keyed the same way — full
   *  scrip-master rows (lot size, tick size, ISIN included), for the
   *  `/instrument` metadata endpoint. */
  etfBySymbol: Map<string, ScripMasterRow>;
  commodityRowBySymbol: Map<string, ScripMasterRow>;
  /** Underlying symbol -> the exchange-defined lot size for its DERIVATIVE
   *  contracts (NIFTY 65, SENSEX 20, ADANIPOWER 3550, ...). Distinct from a
   *  cash-equity row's own `lotSize`, which is always 1 — an option on
   *  RELIANCE trades in multiples of 500 even though RELIANCE shares trade
   *  in 1s. Derived from the OPTIDX/OPTSTK/FUTIDX/FUTSTK rows (~125k of
   *  them) but only the ~239 distinct underlyings are retained. */
  derivativeLotSizeByUnderlying: Map<string, number>;
}

async function loadScripMaster(): Promise<ScripMasterRow[]> {
  console.log('[scrip-master] downloading Dhan instrument master…');
  const res = await fetch(SCRIP_MASTER_URL);
  if (!res.ok) throw new Error(`scrip master download failed: HTTP ${res.status}`);
  const csv = await res.text();
  // NSE_FNO/BSE_FNO are parsed purely to harvest per-underlying derivative
  // lot sizes (see derivativeLotSizeByUnderlying) — no contract rows are
  // retained past `resolveUniverse`, and nothing here is subscribed to the
  // live feed. Order quantity validation is wrong without them.
  const { rows, skipped, outOfScope } = parseScripMaster(csv, {
    segments: ['IDX_I', 'NSE_EQ', 'MCX_COMM', 'NSE_FNO', 'BSE_FNO'],
    series: CASH_SERIES,
  });
  console.log(`[scrip-master] parsed ${rows.length} row(s) in scope (${outOfScope} out of scope, ${skipped.length} skipped)`);
  return rows;
}

const DERIVATIVE_INSTRUMENTS = new Set(['OPTIDX', 'OPTSTK', 'FUTIDX', 'FUTSTK']);

/**
 * Extracts the underlying from a derivative trading symbol by cutting at the
 * expiry token: "BANKNIFTY-Sep2026-72600-CE" -> BANKNIFTY,
 * "BAJAJ-AUTO-Sep2026-14800-CE" -> BAJAJ-AUTO, "GOLD-05Aug2026-FUT" -> GOLD.
 *
 * Splitting on the first "-" is WRONG and was a real bug here: underlyings
 * that contain a hyphen (BAJAJ-AUTO, NAM-INDIA, M&M-…) silently truncated to
 * "BAJAJ"/"NAM", so their option lot size resolved to null and an order
 * ticket would have validated quantity against the wrong (or no) lot.
 */
function underlyingFromContractSymbol(tradingSymbol: string): string | null {
  const match = /^(.+?)-\d{0,2}[A-Za-z]{3}\d{4}-/.exec(tradingSymbol);
  return match ? match[1].toUpperCase() : null;
}

function resolveUniverse(rows: ScripMasterRow[]): ResolvedUniverse {
  const indexBySymbol = new Map<string, ScripMasterRow>();
  const equityBySymbol = new Map<string, ScripMasterRow>();
  const etfRows: ScripMasterRow[] = [];
  const commodityFutRows: ScripMasterRow[] = [];
  const derivativeLotSizeByUnderlying = new Map<string, number>();

  for (const row of rows) {
    if (row.instrument && DERIVATIVE_INSTRUMENTS.has(row.instrument)) {
      // Every contract on one underlying shares its lot size, so first wins.
      const underlying = underlyingFromContractSymbol(row.tradingSymbol);
      if (underlying && row.lotSize && !derivativeLotSizeByUnderlying.has(underlying)) {
        derivativeLotSizeByUnderlying.set(underlying, row.lotSize);
      }
      continue;
    }
    if (row.exchangeSegment === 'IDX_I') {
      indexBySymbol.set(row.tradingSymbol.toUpperCase(), row);
    } else if (row.exchangeSegment === 'NSE_EQ' && row.instrumentType === 'ES') {
      equityBySymbol.set(row.tradingSymbol.toUpperCase(), row);
    } else if (row.exchangeSegment === 'NSE_EQ' && row.instrumentType === 'ETF') {
      etfRows.push(row);
    } else if (row.exchangeSegment === 'MCX_COMM' && row.instrument === 'FUTCOM') {
      commodityFutRows.push(row);
    }
  }

  const stocks: InstrumentMeta[] = [];
  const notFound: string[] = [];
  for (const symbol of FO_STOCK_SYMBOLS) {
    const row = equityBySymbol.get(symbol.toUpperCase());
    if (!row) {
      notFound.push(symbol);
      continue;
    }
    stocks.push({ symbol, displayName: row.displayName || row.symbolName, securityId: row.securityId, exchangeSegment: 'NSE_EQ' });
  }
  for (const alias of LEGACY_STOCK_ALIASES) {
    const row = equityBySymbol.get(alias.dhanTradingSymbol.toUpperCase());
    if (!row) {
      notFound.push(`${alias.symbol} (as ${alias.dhanTradingSymbol})`);
      continue;
    }
    stocks.push({ symbol: alias.symbol, displayName: alias.displayName, securityId: row.securityId, exchangeSegment: 'NSE_EQ' });
  }
  if (notFound.length > 0) {
    console.warn(`[scrip-master] ${notFound.length} stock symbol(s) not found in the master (skipped): ${notFound.join(', ')}`);
  }

  const etfBySymbol = new Map<string, ScripMasterRow>();
  for (const row of etfRows) etfBySymbol.set(row.tradingSymbol.toUpperCase(), row);
  const etfs: InstrumentMeta[] = etfRows
    .map((row) => ({
      symbol: row.tradingSymbol.toUpperCase(),
      displayName: row.displayName || row.symbolName,
      securityId: row.securityId,
      exchangeSegment: 'NSE_EQ' as const,
    }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));

  const now = Date.now();
  const commodities: InstrumentMeta[] = [];
  const commodityRowBySymbol = new Map<string, ScripMasterRow>();
  for (const underlying of COMMODITY_UNDERLYINGS) {
    const candidates = commodityFutRows
      .filter((row) => row.symbolName === underlying.symbol && row.expiryDate && row.expiryDate.getTime() >= now)
      .sort((a, b) => a.expiryDate!.getTime() - b.expiryDate!.getTime());
    const front = candidates[0];
    if (!front) {
      console.warn(`[scrip-master] no unexpired FUTCOM contract found for ${underlying.symbol}`);
      continue;
    }
    const monthLabel = front.expiryDate!.toLocaleString('en-US', { month: 'short' });
    commodities.push({
      symbol: underlying.symbol,
      displayName: `${underlying.displayName} (${monthLabel} fut)`,
      securityId: front.securityId,
      exchangeSegment: 'MCX_COMM',
    });
    commodityRowBySymbol.set(underlying.symbol, front);
  }

  // Sectoral indices, resolved by trading symbol like everything else rather
  // than carrying hardcoded security ids. One that the master does not list is
  // SKIPPED with a warning: a missing tile is honest, a guessed security id
  // would stream some other index's ticks under a sector's name.
  const sectors: InstrumentMeta[] = [];
  const sectorsNotFound: string[] = [];
  for (const tradingSymbol of SECTOR_INDEX_SYMBOLS) {
    const row = indexBySymbol.get(tradingSymbol.toUpperCase());
    if (!row) {
      sectorsNotFound.push(tradingSymbol);
      continue;
    }
    sectors.push({
      symbol: tradingSymbol.toUpperCase(),
      displayName: row.displayName || row.symbolName,
      securityId: row.securityId,
      exchangeSegment: 'IDX_I',
    });
  }
  if (sectorsNotFound.length > 0) {
    console.warn(`[scrip-master] ${sectorsNotFound.length} sector index/indices not found in the master (skipped): ${sectorsNotFound.join(', ')}`);
  }

  console.log(`[scrip-master] resolved ${stocks.length}/${FO_STOCK_SYMBOLS.length + LEGACY_STOCK_ALIASES.length} stocks, ${etfs.length} ETFs, ${commodities.length}/${COMMODITY_UNDERLYINGS.length} commodities, ${sectors.length}/${SECTOR_INDEX_SYMBOLS.length} sector indices, ${indexBySymbol.size} indices and ${equityBySymbol.size} equities available for option-chain lookup, ${derivativeLotSizeByUnderlying.size} derivative lot sizes`);
  return { stocks, etfs, commodities, sectors, indexBySymbol, equityBySymbol, etfBySymbol, commodityRowBySymbol, derivativeLotSizeByUnderlying };
}

interface LiveQuote {
  instrumentId: string;
  symbol: string;
  displayName: string;
  /**
   * The last VALID price, of any age — never a placeholder zero.
   *
   * `null` means one thing only: no valid price has ever been observed for
   * this instrument (a cold start with no recovery file and an upstream that
   * has not answered yet). Clients render that as "—". They must never
   * coalesce it to 0: that is the exact defect this contract exists to
   * prevent, where a closed market reported "NIFTY 50 — 0.00" as though the
   * index had fallen to nothing.
   */
  ltp: number | null;
  /** The previous session's close, as the exchange reported it. */
  previousClose: number | null;
  /** Null — not 0 — when it cannot be computed. An unmoved market and an
   *  unknown move are different facts and must look different. */
  change: number | null;
  changePct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  bid: number | null;
  ask: number | null;
  volume: number | null;
  /** Provenance of `ltp` — 'live' during the session, 'previous-close' or
   *  'last-session-bar' once it is a carried-forward last valid price. Lets a
   *  surface label a frozen price honestly instead of implying a live tick. */
  priceSource: PriceSource | null;
  /** IST trading day (YYYY-MM-DD) `ltp` was observed in. */
  session: string | null;
  marketStatus: 'open' | 'closed';
  updatedAt: string | null;
  source: 'dhan';
}

/**
 * THE source of truth for what every tracked instrument is worth.
 *
 * Replaces the `Map<string, LiveQuote>` this used to be. That map was
 * overwritten wholesale on every tick, so an out-of-session packet — which
 * Dhan fills with zeros because there is nothing live to report — erased the
 * previous close that had arrived moments earlier on the subscribe-time
 * PREV_CLOSE packet. Every write now goes through `LastPriceStore`, which
 * cannot regress a valid price, and its contents survive a restart via
 * `persistLastPrices` below.
 */
const lastPrices = new LastPriceStore();
/** Display metadata per key, kept beside the prices so `snapshot()` can name an
 *  instrument that has no price yet without inventing one for it. */
const metaByKey = new Map<string, { meta: InstrumentMeta; kind: QuoteKind }>();
const sseClients = new Set<http.ServerResponse>();

type QuoteKind = 'index' | 'stock' | 'etf' | 'commodity' | 'sector';

/**
 * Where the last valid prices are kept between runs.
 *
 * Without this the bridge came up blank after every restart outside market
 * hours — a deploy at 16:00, a crash overnight, a laptop resuming — and stayed
 * blank until the next session opened, because a closed exchange sends nothing
 * to repopulate it from. The file holds only public last-traded prices: no
 * credentials, no user data.
 */
const LAST_PRICE_FILE =
  process.env.DHAN_LIVE_LAST_PRICE_FILE || resolve(__dirname, '../.cache/last-prices.json');

function restoreLastPrices(): void {
  try {
    const restored = lastPrices.hydrate(JSON.parse(readFileSync(LAST_PRICE_FILE, 'utf8')));
    console.log(`[last-price] recovered ${restored} last valid prices from ${LAST_PRICE_FILE}`);
  } catch (err) {
    // Absent on a first run, and unreadable is not fatal — the feed refills it.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') console.warn(`[last-price] could not read ${LAST_PRICE_FILE}: ${String(err)}`);
  }
}

function persistLastPrices(): void {
  try {
    mkdirSync(dirname(LAST_PRICE_FILE), { recursive: true });
    // Write-then-rename: a process killed mid-write leaves the previous good
    // file intact rather than a truncated one that hydrates to nothing.
    const tmp = `${LAST_PRICE_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(lastPrices.serialize()), 'utf8');
    renameSync(tmp, LAST_PRICE_FILE);
  } catch (err) {
    console.warn(`[last-price] could not persist to ${LAST_PRICE_FILE}: ${String(err)}`);
  }
}

/**
 * Live LTP for individual OPTION contracts, keyed by Dhan securityId.
 *
 * Dhan's option-chain REST endpoint is rate-limited to roughly one call every
 * 3s, so a chain built purely from it always lags the market — which is what
 * made per-strike prices visibly "stop" between refreshes. The websocket feed
 * has no such limit, so the strikes a user is actually looking at get
 * subscribed on demand (see `ensureOptionSubscription`) and their prices are
 * overlaid onto the chain response. OI / IV / Greeks still come from the REST
 * chain at its own cadence; only the price ticks in real time.
 *
 * Not subscribed at boot: there are ~125k listed contracts and a connection
 * holds 5,000 subscriptions, so slots are spent only where someone is looking.
 */
const optionLtpBySecurityId = new Map<string, number>();

/**
 * Is the NSE cash session trading right now.
 *
 * ── WHAT THIS USED TO BE, AND THE TWO BUGS IT CARRIED (fixed 2026-09-07) ───
 *
 * A local weekday-plus-time-window function, with its own docstring admitting
 * both of its defects:
 *
 *   1. "No holiday calendar available … a trading holiday will show OPEN here
 *      when the exchange is actually closed." That gap was closed for Sentinel
 *      on 2026-08-16 by reading `@tradew/market-data`'s published list; this
 *      bridge was never converted, so the two runtimes disagreed about whether
 *      the market was open on Republic Day.
 *   2. "MCX runs a separate, longer session (until ~23:30 IST); this flag is
 *      reported only for the NSE-listed indices/stocks/ETFs, not the
 *      commodities." That sentence described an INTENT the code did not honour
 *      — `toLiveQuote` stamped this NSE flag onto every quote it built,
 *      commodities included. MCX GOLD therefore reported `closed` from 15:30
 *      while the exchange traded for another eight hours, and because
 *      `execution-fill.ts` refuses a fill on `!marketOpen`, a commodity agent
 *      silently lost two thirds of its session.
 *
 * Both are now one call into the shared venue-session module, which owns the
 * window, the calendar binding and the day boundary for every venue — the same
 * argument that moved the holiday list out of three runtimes and into one
 * package. See `packages/market-data/src/calendar/venue-session.ts`.
 */
function isMarketOpen(now = new Date()): boolean {
  return isVenueOpen('NSE', now);
}

/**
 * Is the venue THIS instrument trades on open right now.
 *
 * The per-instrument answer, and the one that belongs on a quote. `getPrice` in
 * services/api reads `quote.marketStatus === 'open'` straight through into the
 * paper-fill path, so this function is what decides whether a gold order can
 * fill at 18:00.
 */
function isInstrumentVenueOpen(meta: InstrumentMeta, now = new Date()): boolean {
  return isVenueOpen(venueForExchangeSegment(meta.exchangeSegment), now);
}

/**
 * Project one instrument's remembered state into the wire shape.
 *
 * Deliberately a READ. It used to be a constructor taking a single tick, which
 * is why one empty packet could define the whole quote: `previousClose ??
 * open ?? ltp ?? 0` resolved to 0 the moment the exchange stopped sending
 * values, and `?? 0` on bid/ask/volume dressed four more absences as
 * observations. There is nothing to coalesce here — the store either knows a
 * price or reports that it does not.
 */
function liveQuoteFor(key: string): LiveQuote | null {
  const entry = metaByKey.get(key);
  if (!entry) return null;
  const { meta } = entry;
  const quote = lastPrices.get(key);
  const view = toQuoteView(quote);
  return {
    instrumentId: meta.securityId,
    symbol: meta.symbol,
    displayName: meta.displayName,
    ltp: view.ltp,
    previousClose: view.previousClose,
    change: view.change,
    changePct: view.changePct,
    open: quote.open,
    high: quote.high,
    low: quote.low,
    close: quote.close,
    bid: quote.bid,
    ask: quote.ask,
    volume: quote.volume,
    priceSource: view.source,
    session: view.session,
    // THIS INSTRUMENT'S venue, not the NSE one. Was `isMarketOpen()` for every
    // quote, which put MCX commodities on an equity session — see the note on
    // `isMarketOpen` above.
    marketStatus: isInstrumentVenueOpen(meta) ? 'open' : 'closed',
    updatedAt: view.at,
    source: 'dhan',
  };
}

/** Fold one tick into the last-price store. The tick's own fields are already
 *  `undefined`-for-absent (the parser's `price()` rule), so this hands them
 *  straight to the merge without a defaulting step of its own. */
function observeTick(key: string, tick: MarketTick, source: PriceSource = 'live'): void {
  lastPrices.observe(
    key,
    {
      ltp: tick.ltp,
      previousClose: tick.previousClose,
      open: tick.open,
      high: tick.high,
      low: tick.low,
      close: tick.close,
      bid: tick.bid,
      ask: tick.ask,
      volume: tick.volume,
      at: tick.at,
    },
    { source },
  );
}

function snapshot() {
  const indices: LiveQuote[] = [];
  const stocks: LiveQuote[] = [];
  const etfs: LiveQuote[] = [];
  const commodities: LiveQuote[] = [];
  const sectors: LiveQuote[] = [];
  for (const [key, { kind }] of metaByKey) {
    const quote = liveQuoteFor(key);
    if (!quote) continue;
    if (kind === 'index') indices.push(quote);
    else if (kind === 'stock') stocks.push(quote);
    else if (kind === 'etf') etfs.push(quote);
    else if (kind === 'sector') sectors.push(quote);
    else commodities.push(quote);
  }
  // Nifty Bank is a headline index AND the Banking sector index. It is
  // subscribed once, as an index, and lent to the sectors group here rather
  // than tracked twice — see SECTOR_INDEX_SYMBOLS. Like every other row here
  // it carries its real name, "Nifty Bank"; short tile captions are derived
  // client-side.
  const banking = liveQuoteFor(`index:${BANKING_SECTOR_INDEX}`);
  if (banking) sectors.push(banking);
  // The top-level flag stays NSE, deliberately. Its two consumers in
  // services/api are `getOptionPrice` (NSE/BSE index options, correct) and
  // `feedFreshness` (which asks "should ticks be advancing", and the index feed
  // is what that judges). Per-instrument callers must read the quote's own
  // `marketStatus`, which is now venue-correct — a single scalar cannot answer
  // "is the market open" once the snapshot spans two exchanges with different
  // sessions, and pretending it can is the bug fixed above.
  return { marketOpen: isMarketOpen(), indices, sectors, stocks, etfs, commodities };
}

function broadcast() {
  const payload = `data: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of sseClients) res.write(payload);
}

// Ticks arrive far faster than any UI needs — the whole F&O universe fires
// many times a second. Serializing and pushing the entire snapshot on every
// tick is a firehose that janks the browser and stresses the SSE connection
// (which then flickers the market-status pill). Instead, mark the snapshot
// dirty on each tick and flush at a steady, bounded cadence: smooth,
// continuous updates without the per-tick storm.
const BROADCAST_MS = 300;
let dirty = false;
function scheduleBroadcast() {
  dirty = true;
}

let feedStatus = 'idle';
let feedReason: string | undefined;
/** Which last-trade-time encoding the live connection settled on. Published
 *  on /status: the freshness gate is computed from these stamps, so which
 *  interpretation is in force is operational information, not trivia. */
let lttEncoding: string | null = null;

async function startFeed(
  allInstruments: InstrumentMeta[],
  kindOf: (meta: InstrumentMeta) => QuoteKind,
) {
  const accessToken = await dhanCredential.get();
  const clientId = process.env.DHAN_CLIENT_ID;
  if (!accessToken || !clientId) {
    console.error(
      'No Dhan access token — connect the broker in Settings (app-key consent flow), or set DHAN_ACCESS_TOKEN / DHAN_CLIENT_ID in services/market-data/.env',
    );
    process.exit(1);
  }
  console.log(`[dhan] starting feed with token source: ${dhanCredential.state().source}`);

  const feed = new DhanMarketFeed({
    accessToken,
    clientId,
    url: process.env.DHAN_FEED_URL,
    webSocketFactory: (url: string): WebSocketLike => new (WebSocket as any)(url) as unknown as WebSocketLike,
  });

  // Once per connection, not per tick. A vendor change to the last-trade-time
  // encoding was invisible for months precisely because nothing said which
  // interpretation was in force; this line is what makes the next one obvious.
  feed.onLttSettled((encoding) => {
    lttEncoding = encoding;
    console.log(`[${new Date().toISOString()}] [dhan] last-trade-time decoded as ${encoding}`);
  });

  feed.onStatus((event) => {
    feedStatus = event.status;
    feedReason = event.reason;
    // Timestamp, close code and attempt number are all printed.
    //
    // Their absence is why a reconnect storm went undiagnosed across sessions:
    // the line used to read a bare "[dhan] reconnecting" with no clock, no
    // code and no attempt count, so a flap every second and a healthy retry
    // every thirty looked identical in the log, and a close that carried a
    // code (which is most of them — `reason` is usually empty) printed
    // nothing at all about why. A feed that cannot say why it dropped is a
    // feed nobody can fix.
    const parts = [`[${new Date().toISOString()}] [dhan] ${event.status}`];
    if (event.code !== undefined) parts.push(`code=${event.code}`);
    if (event.attempt) parts.push(`attempt=${event.attempt}`);
    if (event.reason) parts.push(`— ${event.reason}`);
    console.log(parts.join(' '));
  });

  // Keyed lookup instead of a linear scan. This runs on EVERY tick across the
  // whole subscribed universe (553 instruments at boot, plus option contracts
  // subscribed on demand), so an O(n) find here burned real CPU per tick.
  const metaByRef = new Map(allInstruments.map((m) => [`${m.exchangeSegment}:${m.securityId}`, m]));

  feed.onTick((tick) => {
    // Option contracts are subscribed on demand and are deliberately not part
    // of `allInstruments` — their price is overlaid onto the option-chain
    // response (see optionLtpBySecurityId) rather than broadcast as a quote.
    // Any derivatives segment — NSE_FNO (NIFTY/BANKNIFTY/stocks) and BSE_FNO
    // (SENSEX/BANKEX) alike. Matching only NSE_FNO silently dropped every
    // SENSEX option tick.
    // `InstrumentRef` declares securityId/exchangeSegment optional (a
    // symbol-only ref is legal — see contracts/instrument-ref.ts), so both must
    // be narrowed before use. `isBrokerAddressable` is the contract's own type
    // guard for exactly this; without it this file does not compile, which is
    // why the bridge could not start.
    if (!isBrokerAddressable(tick.ref)) return;

    if (tick.ref.exchangeSegment.endsWith('_FNO')) {
      if (tick.ltp != null) optionLtpBySecurityId.set(tick.ref.securityId, tick.ltp);
      return;
    }
    const meta = metaByRef.get(`${tick.ref.exchangeSegment}:${tick.ref.securityId}`);
    if (!meta) return;
    // MERGE, never replace. The subscribe-time PREV_CLOSE packet carries only a
    // previous close, a Ticker packet only an LTP, and an out-of-session Quote
    // packet carries nothing at all — so each one has to add to what is known
    // rather than define it. Replacing here is what let a single empty packet
    // wipe a good price.
    observeTick(`${kindOf(meta)}:${meta.symbol}`, tick);
    scheduleBroadcast();
  });

  feed
    .start()
    .then(() => feed.subscribe(allInstruments, 'quote'))
    .catch((err) => console.error('feed failed to start:', err));

  return feed;
}

// ---------------------------------------------------------------------------
// Historical candles — Dhan Data API (REST), the real OHLC history behind the
// TradingView (lightweight-charts) charts. Separate from the live WS feed:
// this is the charged, rate-limited (5 req/sec) Data API, so responses are
// cached briefly to survive a user flipping timeframes and React StrictMode's
// double-mount without burning the daily budget.
// ---------------------------------------------------------------------------

const DHAN_API = 'https://api.dhan.co/v2';
const CANDLE_CACHE_TTL_MS = 60_000;

interface CandleJson {
  timestamp: number; // epoch ms — frontend wraps in new Date()
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
interface DhanChartResponse {
  timestamp?: number[];
  open?: number[];
  high?: number[];
  low?: number[];
  close?: number[];
  volume?: number[];
}

// The candle cache is now `candleGuard` (see below): same TTL, but it also
// coalesces concurrent identical reads and damps faults, which this plain Map
// could not — it was written only on the success path, so the one case that most
// needed damping had none. Kept as a named constant because the guard reads it.

// App CandleInterval -> Dhan intraday interval (minutes). '1d' uses the
// separate /charts/historical (daily) endpoint instead of /charts/intraday.
const INTRADAY_INTERVAL: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '1h': '60' };

function instrumentTypeFor(meta: InstrumentMeta & { instrument?: string }): string {
  // An option contract carries its exact class (OPTIDX/OPTSTK) from the scrip
  // master; it cannot be inferred from the segment, so honour it when present.
  if (meta.instrument) return meta.instrument;
  if (meta.exchangeSegment === 'IDX_I') return 'INDEX';
  if (meta.exchangeSegment === 'NSE_EQ') return 'EQUITY';
  return 'FUTCOM';
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** IST calendar date (YYYY-MM-DD) for `d`, in NSE's own timezone rather than
 *  the server's/UTC's — matching every other date boundary in this file
 *  (see SESSION_WINDOWS, isWithinSession). */
function istYmd(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

/** IST midnight (00:00 IST, i.e. 18:30 UTC the previous day) of the date
 *  `daysAgo` days before `d`'s IST calendar date. */
function istMidnightDaysAgo(d: Date, daysAgo: number): Date {
  const base = new Date(`${istYmd(d)}T00:00:00+05:30`);
  return new Date(base.getTime() - daysAgo * 86_400_000);
}

/** Exchange session windows in IST minutes-from-midnight. NSE cash/index:
 *  09:15-15:30. MCX commodities run their own much longer evening session. */
const SESSION_WINDOWS: Record<string, { openMin: number; closeMin: number }> = {
  IDX_I: { openMin: 9 * 60 + 15, closeMin: 15 * 60 + 30 },
  NSE_EQ: { openMin: 9 * 60 + 15, closeMin: 15 * 60 + 30 },
  // Equity derivatives keep cash-market hours; without these entries option
  // candles would fall through the "unknown segment" branch unfiltered.
  NSE_FNO: { openMin: 9 * 60 + 15, closeMin: 15 * 60 + 30 },
  BSE_FNO: { openMin: 9 * 60 + 15, closeMin: 15 * 60 + 30 },
  MCX_COMM: { openMin: 9 * 60, closeMin: 23 * 60 + 30 },
};

/**
 * True when an intraday candle falls inside its exchange's real trading
 * session (weekday, within session hours, IST).
 *
 * Dhan's intraday chart API appends a synthetic "current price" bar after
 * the close — flat OHLC, zero volume, timestamped hours past 15:30 (e.g.
 * 19:30 IST). Charting that stretched the time axis far beyond the session
 * and made every tick label look wrong. Real candles are unaffected; only
 * the out-of-session stub is dropped.
 */
function isWithinSession(timestampMs: number, exchangeSegment: string): boolean {
  const window = SESSION_WINDOWS[exchangeSegment];
  if (!window) return true; // unknown segment — don't silently discard its data
  const ist = new Date(new Date(timestampMs).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const day = ist.getDay();
  if (day === 0 || day === 6) return false; // no weekend sessions
  const minutes = ist.getHours() * 60 + ist.getMinutes();
  return minutes >= window.openMin && minutes <= window.closeMin;
}

/** Columnar Dhan response -> array-of-candle objects (Candle-shaped, ms ts).
 *  `sessionSegment` is set for intraday requests only — daily candles carry
 *  a date-only timestamp, so filtering those on time-of-day would drop
 *  every one of them. */
function toCandles(data: DhanChartResponse, sessionSegment?: string): CandleJson[] {
  const { timestamp, open, high, low, close, volume } = data;
  if (!Array.isArray(timestamp) || !open || !high || !low || !close) return [];
  const candles = timestamp.map((t, i) => ({
    timestamp: t * 1000,
    open: open[i],
    high: high[i],
    low: low[i],
    close: close[i],
    volume: volume?.[i] ?? 0,
  }));
  return sessionSegment ? candles.filter((c) => isWithinSession(c.timestamp, sessionSegment)) : candles;
}

/**
 * One authenticated Dhan REST call, with the credential lifecycle and the fault
 * taxonomy applied in the one place every caller goes through.
 *
 * Doing this per-call-site is how the old code ended up with three different
 * opinions about what a 4xx meant. Here there is one:
 *
 *   · no credential            → 'auth' fault, and NO upstream call. A request
 *                                with no token is a guaranteed 401 that spends
 *                                rate-limit budget to learn what we know.
 *   · Dhan refuses the token   → the credential is invalidated, so the very next
 *                                call re-reads it from source. This is the
 *                                automatic recovery that used to need a restart.
 *   · anything else non-2xx    → classified, thrown as a typed fault, never
 *                                flattened into an empty success.
 */
/**
 * Rate-limit backoff for every metered Dhan REST route.
 *
 * The option-chain family is bounded by `queueDhanCall`'s floor gap. The chart
 * routes never were, despite `/charts/intraday` being the hotter path — and
 * `UpstreamGuard` bounds duplicate and concurrent reads, not the rate across
 * DISTINCT keys, which is all a multi-symbol scan produces. The bridge's log
 * carried repeated DH-904 refusals on that route, and on the chain route
 * Dhan's blunter warning that further requests may result in the user being
 * blocked.
 *
 * See `RateLimitBreaker` for why this reacts to the vendor's answer rather
 * than guessing a floor gap per endpoint.
 */
const dhanRateLimit = new RateLimitBreaker();

/**
 * Options for one metered POST.
 *
 * ── WHY `credentialHealthSignal` EXISTS ───────────────────────────────────
 *
 * `classifyDhanFault` maps 401, 403 and a body saying "not subscribed" to
 * 'auth', and the handler below then calls `dhanCredential.invalidate()`. That
 * is right for a token Dhan has stopped accepting, and WRONG for an endpoint
 * the account's PLAN does not include: those two are indistinguishable from the
 * status code, and only the first is a fact about the credential.
 *
 * The consequence of conflating them is severe and not obvious. `invalidate()`
 * moves the live token to `rejectedToken`; the next read re-resolves from
 * source, finds the SAME token (the operator has nothing to renew — it was
 * never broken), and `dhan-credential.ts` counts an unchanged token as a failed
 * attempt and re-arms the retry floor. `credentialBreaker()` then reports the
 * credential dead, so `upstreamBreaker` holds open for the candle and expiry
 * guards too. One view of a research page would stop candles and option chains
 * for the whole process, and `/status` would tell the operator to renew a
 * perfectly good token.
 *
 * So an endpoint whose refusal is plausibly about entitlement opts out of
 * signalling credential health. It costs nothing: credential death is detected
 * by the routes this process calls continuously, within seconds. A rarely
 * called, plan-gated endpoint is the worst available detector and the best
 * available source of false positives.
 *
 * Rate limiting is deliberately NOT opted out of — a 429 is a fact about the
 * shared budget regardless of which route provoked it.
 */
interface DhanPostOptions {
  /**
   * Whether an 'auth' refusal on this endpoint should mark the process-wide
   * credential bad. Defaults to true, which is every pre-existing call site.
   */
  credentialHealthSignal?: boolean;
}

async function dhanPost(endpoint: string, body: unknown, options: DhanPostOptions = {}): Promise<unknown> {
  const credentialHealthSignal = options.credentialHealthSignal ?? true;
  const accessToken = await dhanCredential.get();
  if (!accessToken) {
    throw new DhanUpstreamError('auth', 0, dhanCredential.state().lastFault ?? 'no Dhan credential available', endpoint);
  }

  let resp: Response;
  try {
    resp = await fetch(`${DHAN_API}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'access-token': accessToken,
        'client-id': process.env.DHAN_CLIENT_ID ?? '',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new DhanUpstreamError('upstream', 0, err instanceof Error ? err.message : String(err), endpoint);
  }

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    const kind = classifyDhanFault(resp.status, detail);
    if (kind === 'no-market') {
      // Dhan's definitive "this security has no derivatives market under this
      // segment". Information about the instrument, so it is returned as an
      // answer rather than thrown — and the CALLER decides what an empty answer
      // means for its endpoint.
      return null;
    }
    if (kind === 'auth' && credentialHealthSignal) {
      // The load-bearing line. Marking the credential bad is what makes the
      // next request re-read the renewed token instead of presenting the dead
      // one forever.
      dhanCredential.invalidate(`${resp.status} ${detail.slice(0, 160)}`);
    } else if (kind === 'auth') {
      // Reported as a fault to this caller only. See `DhanPostOptions`: the
      // credential is not implicated, because this endpoint cannot tell a dead
      // token from a plan that does not include it.
      console.warn(
        `[dhan] ${endpoint} refused with ${resp.status}; not treated as a credential fault ` +
          `(likely a plan entitlement). Candles and chains are unaffected.`,
      );
    }
    console.warn(`[dhan] ${endpoint} ${resp.status} (${kind}): ${detail.slice(0, 200)}`);
    const fault = new DhanUpstreamError(kind, resp.status, detail.slice(0, 300), endpoint);
    // Remember a rate-limit refusal so the next caller is turned away here
    // instead of sending a request Dhan has already said it will reject. A
    // refusal pauses the WHOLE REST surface, which is the conservative reading
    // of a complaint Dhan words as being about the user. Clearing is scoped to
    // the endpoint that was refused — see `noteSuccess`.
    dhanRateLimit.note(fault);
    throw fault;
  }

  // A 200 proves THIS endpoint's limit is not currently breached, whatever it
  // said a moment ago. The endpoint matters: `/optionchain` succeeds on its
  // 3.1 s floor gap while `/charts/intraday` is being refused, so an unscoped
  // success cancelled the chart route's hold-off within about three seconds
  // and the backoff never accumulated. Any other endpoint recovers on the
  // cooldown timer instead.
  dhanRateLimit.noteSuccess(endpoint);
  return resp.json();
}

/**
 * What the guards consult: a dead credential OR a breached rate limit. Both are
 * per-process facts, so neither is worth re-discovering per symbol.
 */
function upstreamBreaker(): DhanUpstreamError | null {
  return credentialBreaker() ?? dhanRateLimit.isOpen();
}

/**
 * The breaker the guards consult: while the credential is known-dead, no key is
 * worth attempting, because the fault is per-process rather than per-symbol.
 * Damping it per-key would still admit one call per symbol per window.
 */
function credentialBreaker(): DhanUpstreamError | null {
  if (dhanCredential.healthy) return null;
  const state = dhanCredential.state();
  // Only hold the breaker open while a re-resolution is deliberately being
  // withheld. Outside that floor, let the call through: that attempt is what
  // re-reads the credential and recovers.
  if (state.retryingInMs === null) return null;
  return new DhanUpstreamError('auth', 0, state.lastFault ?? 'Dhan credential unavailable', 'credential');
}

async function fetchDhanCandles(meta: InstrumentMeta, interval: string, from: Date, to: Date): Promise<CandleJson[]> {
  const isDaily = interval === '1d';
  const body: Record<string, string> = {
    securityId: meta.securityId,
    exchangeSegment: meta.exchangeSegment,
    instrument: instrumentTypeFor(meta),
    fromDate: istYmd(from),
    toDate: istYmd(to),
  };
  if (!isDaily) body.interval = INTRADAY_INTERVAL[interval] ?? '5';

  // Rate limit, expired token, missing Data-API entitlement — every one of
  // these is a real fault the caller must be told about, verbatim, and NOT as an
  // empty candle array. This used to fall through to a seeded random walk that
  // the route then labelled `source: 'dhan'`, so an option chart silently drew
  // index-level prices for a contract worth a couple of hundred rupees and
  // nothing on screen said so. See the no-fabricated-data rule (2026-07-26).
  // `dhanPost` now classifies and throws; see its header.
  const data = (await dhanPost(isDaily ? '/charts/historical' : '/charts/intraday', body)) as DhanChartResponse | null;

  // Dhan answered. An empty series here is a genuine "no bars for this
  // contract" (illiquid strike, listed today, outside the retained window),
  // not a fault — returned as-is so the UI says "no traded history" rather
  // than "API down".
  if (!data) return [];
  return toCandles(data, isDaily ? undefined : meta.exchangeSegment);
}

// ---------------------------------------------------------------------------
// Option chain — Dhan's Option Chain REST API (real strikes/OI/volume/IV/
// Greeks per underlying+expiry), proxied the same way as the historical
// candles above. Separate concerns from the live WS feed: this is spot
// price + derivatives data, POST-only, and rate-limited hard by Dhan (docs:
// no more than one call every ~3s) — so every call here is serialized
// through one queue with a floor gap, on top of a short response cache, so
// no burst of browser tabs/polls can ever exceed that regardless of traffic.
// ---------------------------------------------------------------------------

interface OptionUnderlying {
  securityId: string;
  /** IDX_I for indices (their own segment); NSE_FNO for stocks — Dhan's
   *  option chain always addresses the underlying by its equity security id
   *  but the *derivatives* segment, not NSE_EQ. */
  underlyingSeg: 'IDX_I' | 'NSE_FNO';
}

/** Full tradeable metadata for the /instrument route — everything an order
 *  management system needs before accepting an order (see resolveInstrumentMetadata). */
interface InstrumentMetadataOut {
  symbol: string;
  displayName: string;
  tradingSymbol: string;
  exchange: string;
  exchangeSegment: string;
  securityId: string;
  instrumentType: 'INDEX' | 'EQUITY' | 'ETF' | 'COMMODITY_FUT';
  isin: string | null;
  /** Lot size for trading THIS instrument as-is (cash equity/ETF = 1). */
  lotSize: number;
  /** Lot size for this underlying's option/future contracts — NIFTY 65,
   *  SENSEX 20, RELIANCE 500 — or null when it has no derivatives market.
   *  Always differs from `lotSize` above for cash instruments, and is the
   *  one an option order ticket must use. */
  derivativeLotSize: number | null;
  tickSize: number;
  /** ISO date — commodity futures only (their contract's expiry). */
  expiryDate: string | null;
}

interface DhanOptionLegRaw {
  last_price?: number;
  previous_close_price?: number;
  oi?: number;
  previous_oi?: number;
  volume?: number;
  previous_volume?: number;
  implied_volatility?: number;
  top_bid_price?: number;
  top_ask_price?: number;
  greeks?: { delta?: number; theta?: number; gamma?: number; vega?: number };
}
interface DhanOptionChainRaw {
  status: string;
  data?: { last_price?: number; oc?: Record<string, { ce?: DhanOptionLegRaw; pe?: DhanOptionLegRaw }> };
}

interface OptionLegOut {
  ltp: number;
  previousClose: number;
  oi: number;
  previousOi: number;
  volume: number;
  previousVolume: number;
  iv: number;
  bid: number;
  ask: number;
  delta: number | null;
  theta: number | null;
  gamma: number | null;
  vega: number | null;
}
interface OptionStrikeOut {
  strike: number;
  ce: OptionLegOut | null;
  pe: OptionLegOut | null;
}

let optionChainQueue: Promise<unknown> = Promise.resolve();
let lastOptionChainCallAt = 0;
/**
 * Floor gap between consecutive Dhan option-chain-family calls. Dhan documents
 * no more than one call every ~3s; this sat at 2,500 ms, i.e. ~24 calls/min
 * against a ~20/min ceiling. A page left open kept that up indefinitely, so
 * Dhan eventually started declining — invisible on the chain itself (it serves
 * `lastGoodChain`) but not on the charts, which had no such protection. 3,100 ms
 * keeps a margin over the documented minimum rather than riding exactly on it.
 */
const OPTION_CHAIN_MIN_GAP_MS = 3_100;

/** How many strikes either side of spot get a live websocket subscription per
 *  underlying+expiry (each costs two slots, CE + PE). The chain table shows 9
 *  and the chart reads one, so 15 covers the visible window plus room to scroll
 *  without spending slots on deep-OTM strikes nobody is watching. */
const OPTION_STREAM_STRIKES = 15;

/**
 * Depth cap on the shared option-chain FIFO.
 *
 * ── WHY A CAP IS NOT OPTIONAL ─────────────────────────────────────────────
 *
 * The queue is process-wide and enforces a 3.1s floor gap, so wait time grows
 * linearly with queue depth while every CALLER has a fixed deadline —
 * `SENTINEL_LIVE_FEED_TIMEOUT_MS`, 4,000 ms. Measured on 2026-08-17 with six
 * concurrent expirylist requests for distinct symbols:
 *
 *   ITC 34ms · WIPRO 3,148ms · AXISBANK 6,260ms · LT 9,358ms
 *   BEL 12,463ms · DLF 15,566ms
 *
 * Four of six blew past the 4s abort. And because an aborted HTTP client does
 * NOT cancel work already queued here, those four upstream calls still ran, at
 * 3.1s each, spending the rate-limited budget on answers nobody would read —
 * while the next poll enqueued four more behind them. That is how a queue
 * intended to protect the rate limit became the thing that guaranteed every
 * concurrent user a timeout.
 *
 * Worse, downstream, a 4s abort was read as "this symbol has no option chain"
 * (see `fetchExpiryList`). So the second and subsequent concurrent users were
 * told NIFTY has no options — the exact screenshot symptom — purely because
 * someone else asked first.
 *
 * Two changes fix the mechanism rather than the timing:
 *
 *  · REJECT INSTEAD OF ENQUEUE when the projected wait already exceeds what a
 *    caller can wait for. A fast, honest "rate-limited, try again" beats a slow
 *    answer nobody is still listening for, and it keeps the queue short enough
 *    that the callers who DO get in are served inside their deadline.
 *
 *  · The `UpstreamGuard` in front collapses concurrent callers for the SAME key
 *    onto one queue slot, so depth now tracks distinct symbols rather than
 *    request count.
 */
const OPTION_QUEUE_MAX_WAIT_MS = Number(process.env.DHAN_OPTION_QUEUE_MAX_WAIT_MS ?? 3_500);

/** How many calls are waiting on the shared FIFO right now. */
let optionQueueDepth = 0;

/** Serializes every Dhan option-chain-family call (expirylist + chain)
 *  through one FIFO queue with a floor gap between calls, regardless of how
 *  many browser tabs or symbols are asking concurrently. */
function queueDhanCall<T>(fn: () => Promise<T>): Promise<T> {
  // Projected wait for a slot appended right now: everything already queued
  // must clear its own floor gap first.
  const projectedWaitMs =
    Math.max(0, lastOptionChainCallAt + OPTION_CHAIN_MIN_GAP_MS - Date.now()) +
    optionQueueDepth * OPTION_CHAIN_MIN_GAP_MS;
  if (projectedWaitMs > OPTION_QUEUE_MAX_WAIT_MS) {
    return Promise.reject(
      new DhanUpstreamError(
        'rate-limit',
        429,
        `option-chain queue is ${optionQueueDepth} deep; a slot is ~${Math.round(projectedWaitMs)}ms away, ` +
          `beyond the ${OPTION_QUEUE_MAX_WAIT_MS}ms a caller can wait. Shed rather than queued.`,
        'optionchain-queue',
      ),
    );
  }

  optionQueueDepth++;
  const run = optionChainQueue.then(async () => {
    const wait = Math.max(0, lastOptionChainCallAt + OPTION_CHAIN_MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastOptionChainCallAt = Date.now();
    try {
      return await fn();
    } finally {
      optionQueueDepth--;
    }
  });
  // Keep the chain alive even when a call fails — swallow here, the caller
  // below still sees the real rejection via `run`.
  optionChainQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Traded expiries for one underlying, or `[]` when it genuinely has no
 * derivatives market.
 *
 * ── THE BUG THIS FIXES ────────────────────────────────────────────────────
 *
 * This used to be `if (resp.status >= 400 && resp.status < 500) return []`. The
 * comment justified it correctly for ONE case — Dhan answers 4xx ("813 Invalid
 * SecurityId") for a cash-only stock, which really does mean "no option chain".
 *
 * But 401 and 429 are also 4xx. So a dead access token, or a burst of concurrent
 * users tripping Dhan's ~1-call-per-3s option-chain limit, reported that NIFTY
 * has no option chain — and the route cached that answer for five minutes and
 * served it to everyone. Downstream, `useExpiries` turned it into
 * `status: 'unavailable'` and the watch creator printed the self-contradiction
 * captured in the 2026-08-17 screenshots:
 *
 *   "NIFTY has no live option chain, so this watch will follow the underlying
 *    itself. Indices like NIFTY, BANKNIFTY, FINNIFTY and SENSEX have one."
 *
 * A message that argues with itself is the signature of exactly this class of
 * bug: code inferred a fact about the market from a failure of our own
 * plumbing. `classifyDhanFault` now makes that inference impossible — only
 * Dhan's genuine no-market answer reaches the `[]` return, and everything else
 * throws a typed fault that must be handled as a fault.
 */
async function fetchExpiryList(u: OptionUnderlying): Promise<string[]> {
  const json = (await dhanPost('/optionchain/expirylist', {
    UnderlyingScrip: Number(u.securityId),
    UnderlyingSeg: u.underlyingSeg,
  })) as { data?: string[] } | null;
  // `null` is `dhanPost`'s 'no-market' verdict — the one case the old blanket
  // 4xx branch was actually written for.
  if (!json) return [];
  return json.data ?? [];
}

/**
 * The expiry a request will ACTUALLY be served on, decided here rather than
 * trusted from the query string.
 *
 * ── WHY THE SERVER DECIDES THIS AT ALL ─────────────────────────────────────
 *
 * On 2026-08-19 a browser asked this bridge for `NIFTY 2026-08-18` — a series
 * that had expired the previous day — because its own state had gone stale. The
 * bridge did as it was told, Dhan returned nothing for a contract that no longer
 * trades, and the empty reply was rendered as "No live chain for NIFTY 18 Aug
 * right now", which reads as a market-data outage rather than a rolled-over
 * series.
 *
 * The frontend fix stops the stale request being SENT. This stops it being
 * SERVED, which is the half that survives a client we did not write, an old tab,
 * a bookmarked URL, or the next state bug of the same shape. The client is told
 * what happened (`requestedExpiry` vs `resolvedExpiry` on every response), so
 * "the server quietly gave me something else" is not a new way for the two to
 * disagree — it is the mechanism by which they are forced to agree.
 *
 * Costs one expiry-list read, which `expiryGuard` serves from a 5-minute cache
 * and collapses across concurrent callers, so the steady-state upstream cost of
 * this validation is zero.
 */
async function resolveRequestedExpiry(
  symbol: string,
  underlying: OptionUnderlying,
  requestedExpiry: string,
): Promise<ExpiryResolution> {
  const raw = await expiryGuard.get(symbol.toUpperCase(), () => queueDhanCall(() => fetchExpiryList(underlying)));
  return resolveActiveExpiry({
    symbol: symbol.toUpperCase(),
    availableExpiries: raw,
    requestedExpiry,
  });
}

function toLegOut(raw: DhanOptionLegRaw | undefined): OptionLegOut | null {
  if (!raw) return null;
  const previousClose = raw.previous_close_price ?? 0;
  return {
    // Same invariant as every other instrument on this bridge: a contract that
    // has not printed a trade in the current session has no live premium, and
    // Dhan reports that as `last_price: 0`. Its last valid price is the
    // previous close, which is what a trader looking at a closed chain needs to
    // see. 0 survives only when the contract genuinely has no prior close
    // either — a strike listed today that has never traded.
    ltp: isValidPrice(raw.last_price) ? raw.last_price : previousClose,
    previousClose,
    oi: raw.oi ?? 0,
    previousOi: raw.previous_oi ?? 0,
    volume: raw.volume ?? 0,
    previousVolume: raw.previous_volume ?? 0,
    iv: raw.implied_volatility ?? 0,
    bid: raw.top_bid_price ?? 0,
    ask: raw.top_ask_price ?? 0,
    delta: raw.greeks?.delta ?? null,
    theta: raw.greeks?.theta ?? null,
    gamma: raw.greeks?.gamma ?? null,
    vega: raw.greeks?.vega ?? null,
  };
}

async function fetchOptionChain(u: OptionUnderlying, expiry: string): Promise<{ spot: number | null; strikes: OptionStrikeOut[] }> {
  const json = (await dhanPost('/optionchain', {
    UnderlyingScrip: Number(u.securityId),
    UnderlyingSeg: u.underlyingSeg,
    Expiry: expiry,
  })) as DhanOptionChainRaw | null;
  // No derivatives market — see fetchExpiryList. A FAULT, by contrast, now
  // throws out of `dhanPost` rather than arriving here as an empty chain.
  if (!json) return { spot: null, strikes: [] };
  const strikes = Object.entries(json.data?.oc ?? {})
    .map(([k, v]) => ({ strike: Number(k), ce: toLegOut(v.ce), pe: toLegOut(v.pe) }))
    .sort((a, b) => a.strike - b.strike);
  // `?? null` alone let Dhan's out-of-session `last_price: 0` through as a
  // spot of zero, which is where every strike's moneyness and the ATM anchor
  // were computed from. Absent is null here; the caller substitutes the
  // underlying's own last valid price.
  return { spot: isValidPrice(json.data?.last_price) ? (json.data?.last_price as number) : null, strikes };
}

/**
 * Load bounding for the two metered candle routes.
 *
 * `/optionchain` has had `optionChainInFlight` since it was written; `/candles`
 * never did, despite being the hotter route (every Sentinel observation reads
 * four series through it). Measured on 2026-08-17 against the running bridge:
 * 50 concurrent identical `/candles` requests produced 50 upstream Dhan calls,
 * and 8 sequential identical FAILING requests produced 8 more, because
 * `candleCache.set` ran only on the success path.
 *
 * The TTL matches the old `CANDLE_CACHE_TTL_MS` exactly, so nothing about
 * freshness changes — what changes is that concurrent callers now share one
 * call, and a fault costs one call instead of one per request. See
 * `UpstreamGuard`'s header for the full arithmetic.
 */
const candleGuard = new UpstreamGuard<CandleJson[]>({
  ttlMs: CANDLE_CACHE_TTL_MS,
  isOpen: upstreamBreaker,
});

/** Reference data, so its own long TTL. Same guard, same fault damping. */
const expiryGuard = new UpstreamGuard<string[]>({
  ttlMs: 5 * 60_000,
  isOpen: upstreamBreaker,
});

/**
 * Company fundamentals. A six-hour TTL, which is not a tuning choice.
 *
 * `/data/companyinfo` answers with a quarterly filing: the shareholding
 * pattern carries its own `REPORTING_PERIOD` and changes four times a year,
 * and market cap / EPS move no faster than a session. So the cheapest correct
 * refresh interval is "much longer than anything a user will sit through", and
 * the thing worth protecting is the shared 5 req/sec Data-API budget this
 * process spends on candles and option chains for every TradeW user at once
 * (one designated Dhan account — see `dhan-credential.ts`).
 *
 * One security per upstream call is the API's own limit, so the guard is keyed
 * per symbol and concurrent readers of the same stock share one call.
 */
const COMPANY_INFO_TTL_MS = 6 * 60 * 60_000;
const companyInfoGuard = new UpstreamGuard<CompanyInfoOut | null>({
  ttlMs: COMPANY_INFO_TTL_MS,
  isOpen: upstreamBreaker,
});

/**
 * Live news headlines from Dhan's `/data/newsheadline`.
 *
 * ── WHY THE BRIDGE AND NOT services/api ───────────────────────────────────
 *
 * This process already holds the Dhan credential (see `dhan-credential.ts`)
 * and already owns the shared Data-API rate budget. services/api holds
 * neither, so having IT call Dhan directly would mean a second copy of the
 * credential and a second, uncoordinated consumer of the same 5 req/sec.
 * `NewsService` fetches this route over localhost instead.
 *
 * ── THE ENTITLEMENT CAVEAT ────────────────────────────────────────────────
 *
 * `/data/newsheadline` is documented as a **Pro Traders Plan** endpoint. An
 * account without it gets a 4xx, which is why this call sets
 * `credentialHealthSignal: false`: a refusal here says nothing about whether
 * the token is alive, and marking the process-wide credential bad would take
 * quotes, candles and option chains down with it over a plan the account
 * never had. The route reports the fault and the newswire feeds carry on —
 * Dhan is one more source in `NewsService`, never the only one.
 *
 * Five minutes matches the RSS cache in `NewsService`: headlines move on the
 * order of minutes, and polling faster only re-reads the same list.
 */
const NEWS_TTL_MS = 5 * 60_000;
const newsGuard = new UpstreamGuard<DhanNewsItemOut[]>({
  ttlMs: NEWS_TTL_MS,
  isOpen: upstreamBreaker,
});

/**
 * One headline, as this bridge publishes it.
 *
 * `overallSentiment` is read off the wire and DELIBERATELY NOT carried. Dhan
 * labels each item BULLISH/BEARISH/NEUTRAL for a named stock, and republishing
 * that is the platform asserting what a headline MEANS for an instrument — a
 * short step from a recommendation, and the exact thing `NewsService`'s header
 * says needs a compliance review before it goes near a user. Reporting what
 * was published is not that. If the review ever happens, the field is one line
 * away; until then it must not leak through by accident.
 */
interface DhanNewsItemOut {
  id: string;
  title: string;
  summary: string;
  /** ISO-8601. Dhan sends a naive "YYYY-MM-DD HH:mm:ss" in IST. */
  publishedAt: string;
  /** Dhan's own category enum, e.g. COMPANIES / EQUITY_MARKETS / IPO. */
  category: string;
  /** The stock the item is about, when it names one. */
  stockName: string | null;
  symbol: string | null;
}

/**
 * Dhan's `publishDate` carries NO timezone — "2026-11-13 10:42:00" — and it is
 * exchange-local, i.e. IST. `new Date(...)` on that string is parsed as the
 * SERVER's local time, so the same headline would be stamped differently on a
 * laptop in Mumbai and a container in UTC, and on the latter every item would
 * read five and a half hours early. IST has no DST and India has one civil
 * offset, so the correct conversion is a fixed +05:30 — stated here rather
 * than inherited from wherever the process happens to run.
 */
function istTimestampToIso(raw: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, sec] = match;
  const parsed = new Date(`${y}-${mo}-${d}T${h}:${mi}:${sec ?? '00'}+05:30`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

async function fetchDhanNews(limit: number): Promise<DhanNewsItemOut[]> {
  const json = (await dhanPost(
    '/data/newsheadline',
    {
      dhanClientId: process.env.DHAN_CLIENT_ID ?? '',
      categories: ['ALL'],
      limit,
    },
    // Pro Traders Plan endpoint — see the guard's header. A refusal here is
    // not evidence that the credential is dead.
    { credentialHealthSignal: false },
  )) as { data?: { latestNews?: unknown } } | null;

  const latest = json?.data?.latestNews;
  if (!Array.isArray(latest)) return [];
  if (latest.length === 0) return [];

  const out: DhanNewsItemOut[] = [];
  let kept = 0;
  for (const entry of latest) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const newsObject = (row.newsObject ?? {}) as Record<string, unknown>;

    const title = typeof newsObject.title === 'string' ? newsObject.title.trim() : '';
    // A headline with no title is not renderable, and inventing one from the
    // body would be writing the news rather than reporting it.
    if (!title) continue;

    const publishedRaw = typeof row.publishDate === 'string' ? row.publishDate : '';
    const publishedAt = publishedRaw ? istTimestampToIso(publishedRaw) : null;
    // An item whose timestamp cannot be read is DROPPED rather than stamped
    // with `now`: these are merged newest-first with the newswires, so a
    // fabricated "now" would not just be wrong, it would sort itself to the
    // top of the page.
    if (!publishedAt) continue;

    const symbol = typeof row.smSymbol === 'string' && row.smSymbol.trim() ? row.smSymbol.trim() : null;
    const stockName = typeof row.stockName === 'string' && row.stockName.trim() ? row.stockName.trim() : null;

    kept += 1;
    out.push({
      // Dhan publishes no id and no permalink, so identity is composed from
      // the fields that do distinguish an item. `NewsService` de-duplicates on
      // this, which is why it must not collapse across different headlines.
      id: `dhan:${publishedAt}:${symbol ?? 'mkt'}:${title.slice(0, 80)}`,
      title,
      summary: typeof newsObject.text === 'string' ? newsObject.text.trim().slice(0, 400) : '',
      publishedAt,
      category: typeof row.category === 'string' ? row.category : 'ALL',
      stockName,
      symbol,
    });
  }

  // Dhan answered with headlines and NOT ONE of them survived parsing. That is
  // not "no news": it means every item was rejected by the title or timestamp
  // check above, which in practice means the response shape has moved —
  // most likely `publishDate` no longer matching `istTimestampToIso`.
  //
  // Worth a loud line because the failure is otherwise invisible: an empty
  // array is indistinguishable from a quiet news day, and `NewsService` would
  // go on serving newswire headlines forever without anything suggesting the
  // Dhan source had silently stopped contributing.
  if (kept === 0) {
    const sample = (latest[0] as Record<string, unknown> | undefined)?.publishDate;
    console.warn(
      `[dhan] /data/newsheadline returned ${latest.length} item(s) but none were usable — ` +
        `the response shape may have changed (first publishDate: ${JSON.stringify(sample)})`,
    );
  }
  return out;
}

/** Dhan's `CO`/`RATIOS`/`SHP` sections, verbatim — every value a string, as
 *  the vendor sends them. Nothing is coerced here: the consumer owns parsing,
 *  so an unparseable value stays visible instead of becoming a silent 0. */
interface CompanyInfoOut {
  symbol: string;
  securityId: string;
  exchangeSegment: string;
  /** Section name → metric → raw string. Absent sections are absent keys. */
  sections: Record<string, Record<string, string>>;
  /** When THIS process called Dhan. The vendor stamps no time on the response,
   *  so this is the only freshness fact that exists, and it must travel. */
  fetchedAt: string;
}

/** Metric sections `/data/companyinfo` accepts. Anything else is rejected
 *  before it reaches Dhan rather than being forwarded and 400'd. */
const COMPANY_INFO_METRICS = new Set(['CO', 'RATIOS', 'SHP']);

/**
 * One equity's fundamental sections from Dhan.
 *
 * ## Parsed strictly, on purpose
 *
 * The published sample for this endpoint shows the `CO` section only, so the
 * exact shape of `RATIOS` and `SHP` inside `data` is an INFERENCE from the
 * documented response-parameter tables, not something this repository has seen
 * on the wire. Everything here therefore validates rather than assumes: a
 * section that is missing, not an object, or carries a non-string value is
 * dropped, and a response with no usable section at all returns null so the
 * caller reports "unavailable" instead of rendering an empty register.
 *
 * That is the same posture `fundamentals.contract.ts` takes — "we do not have
 * this number" must be representable and "we have a made-up number" must not.
 * A shareholding panel is the specific surface this matters most on: the page
 * it replaced showed a hardcoded 50.13% promoter holding for every company.
 */
async function fetchCompanyInfo(
  meta: { symbol: string; securityId: string; exchangeSegment: string },
  metrics: string[],
): Promise<CompanyInfoOut | null> {
  const json = (await dhanPost(
    '/data/companyinfo',
    {
      securityId: meta.securityId,
      exchangeSegment: meta.exchangeSegment,
      instrument: 'EQUITY',
      metrics,
    },
    // No repository has made a real call to this endpoint, so a 403 here is at
    // least as likely to mean "not on this plan" as "token dead" — and the
    // request body itself is inferred from the docs. See `DhanPostOptions`.
    { credentialHealthSignal: false },
  )) as { data?: unknown } | null;

  const raw = json?.data;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const sections: Record<string, Record<string, string>> = {};
  for (const name of metrics) {
    const section = (raw as Record<string, unknown>)[name];
    if (!section || typeof section !== 'object' || Array.isArray(section)) continue;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(section as Record<string, unknown>)) {
      // Dhan documents every metric as a String. A number would still be
      // usable, so it is accepted and stringified; an object or null is a
      // shape we do not understand and is dropped rather than guessed at.
      if (typeof value === 'string') out[key] = value;
      else if (typeof value === 'number' && Number.isFinite(value)) out[key] = String(value);
    }
    if (Object.keys(out).length > 0) sections[name] = out;
  }

  if (Object.keys(sections).length === 0) return null;
  return {
    symbol: meta.symbol,
    securityId: meta.securityId,
    exchangeSegment: meta.exchangeSegment,
    sections,
    fetchedAt: new Date().toISOString(),
  };
}

/** How a fault is reported on the wire. See `describeFault`. */
interface FaultOut {
  fault: 'auth' | 'rate-limit' | 'upstream';
  error: string;
  /** True when only an operator can fix this — a renewed Dhan token. */
  needsOperator: boolean;
}

/**
 * Render a fault for a JSON route.
 *
 * The critical property: `fault` is present and named. Every consumer of this
 * bridge previously had to infer "did this fail, or is there genuinely no data"
 * from an empty array, and every one of them inferred it wrong at least once.
 * An explicit discriminator makes the correct handling checkable rather than
 * customary.
 */
function describeFault(err: unknown): FaultOut {
  if (err instanceof DhanUpstreamError) {
    return { fault: err.kind, error: err.message, needsOperator: err.needsOperator };
  }
  return { fault: 'upstream', error: err instanceof Error ? err.message : String(err), needsOperator: false };
}

async function main(): Promise<void> {
  // Warm the credential before anything touches Dhan. Not load-bearing any
  // more — `dhanPost` resolves lazily and re-resolves on rejection — but it
  // surfaces a misconfigured token at boot rather than on the first request.
  await dhanCredential.get();
  const rows = await loadScripMaster();
  const { stocks, etfs, commodities, sectors, indexBySymbol, equityBySymbol, etfBySymbol, commodityRowBySymbol, derivativeLotSizeByUnderlying } =
    resolveUniverse(rows);
  const ALL_INSTRUMENTS: InstrumentMeta[] = [...INDEX_INSTRUMENTS, ...sectors, ...stocks, ...etfs, ...commodities];
  const stockSymbols = new Set(stocks.map((m) => m.symbol));
  const etfSymbols = new Set(etfs.map((m) => m.symbol));
  const commoditySymbols = new Set(commodities.map((m) => m.symbol));
  const sectorSymbols = new Set(sectors.map((m) => m.symbol));

  function kindOf(meta: InstrumentMeta): QuoteKind {
    if (stockSymbols.has(meta.symbol)) return 'stock';
    if (etfSymbols.has(meta.symbol)) return 'etf';
    if (commoditySymbols.has(meta.symbol)) return 'commodity';
    if (sectorSymbols.has(meta.symbol)) return 'sector';
    return 'index';
  }

  /**
   * Resolves ANY symbol's option-chain underlying dynamically against the
   * full scrip master — not the curated live-feed lists above. This is what
   * makes "does X have options" a live question answered per-request (see
   * the two routes below), not a maintained whitelist/blacklist: every NSE
   * index and every NSE equity is checkable, and Dhan's own expirylist
   * response (empty vs non-empty) is the only thing that decides the answer.
   */
  function resolveOptionUnderlying(symbol: string): OptionUnderlying | null {
    const key = symbol.toUpperCase();
    const idx = indexBySymbol.get(key);
    if (idx) return { securityId: idx.securityId, underlyingSeg: 'IDX_I' };
    const eq = equityBySymbol.get(key);
    if (eq) return { securityId: eq.securityId, underlyingSeg: 'NSE_FNO' };
    return null;
  }

  /**
   * Full tradeable metadata for ANY symbol the bridge can resolve — the
   * one endpoint an order-management system needs before it can place an
   * order: lot size (quantity must be a multiple), tick size (price must be
   * a multiple), exchange/segment/security id (for broker-style routing),
   * ISIN. Sourced straight from the scrip-master rows already in memory —
   * no separate instrument catalog to keep in sync.
   */
  function resolveInstrumentMetadata(symbol: string): InstrumentMetadataOut | null {
    const key = symbol.toUpperCase();
    const row = indexBySymbol.get(key) ?? etfBySymbol.get(key) ?? equityBySymbol.get(key) ?? commodityRowBySymbol.get(key);
    if (!row) return null;
    const instrumentType: InstrumentMetadataOut['instrumentType'] = indexBySymbol.has(key)
      ? 'INDEX'
      : etfBySymbol.has(key)
        ? 'ETF'
        : equityBySymbol.has(key)
          ? 'EQUITY'
          : 'COMMODITY_FUT';
    return {
      symbol: key,
      displayName: row.displayName || row.symbolName,
      tradingSymbol: row.tradingSymbol,
      exchange: row.exchange,
      exchangeSegment: row.exchangeSegment,
      securityId: row.securityId,
      instrumentType,
      isin: row.isin ?? null,
      lotSize: row.lotSize ?? 1,
      derivativeLotSize: derivativeLotSizeByUnderlying.get(key) ?? null,
      tickSize: row.tickSize ?? 0.05,
      // Only real for a commodity future — the master writes a "0001-01-01"
      // placeholder (not a blank) on index/equity/ETF rows to mean "no
      // expiry", which parses to a truthy Date; surfacing that would look
      // like a real expiry a millennium ago instead of "not applicable".
      expiryDate: instrumentType === 'COMMODITY_FUT' && row.expiryDate ? row.expiryDate.toISOString() : null,
    };
  }

  // Expiry lists are cached by `expiryGuard` (5-minute TTL, same as the Map it
  // replaces) so a FAULT can no longer be stored as "this symbol has no options".
  const optionChainCache = new Map<string, { at: number; payload: { spot: number | null; strikes: OptionStrikeOut[] } }>();
  // Just long enough to collapse concurrent callers (the chain table and the
  // contract chart both ask for the same underlying+expiry) onto one upstream
  // call, without holding a stale chain past the queue's own gap. Was 5s, which
  // stacked on top of the client's old 15s poll to make the chain visibly lag
  // the market.
  const OPTION_CHAIN_TTL_MS = 2_000;
  /** In-flight upstream chain calls, so concurrent cache misses for the same
   *  underlying+expiry share one Dhan request instead of each enqueuing their
   *  own and tripping the rate limit. */
  const optionChainInFlight = new Map<string, Promise<{ spot: number | null; strikes: OptionStrikeOut[] }>>();
  /** Last non-empty chain per underlying+expiry. A rate-limited or failed
   *  refresh serves this (with live websocket prices overlaid) rather than an
   *  empty chain — a blank table reads as "the market stopped".
   *
   *  Stamped with `at` because one consumer of this map now has to answer
   *  "how old?" rather than only "is there one?": when the EXPIRY LOOKUP is
   *  what got shed, `decideDegradedChain` serves this chain without any
   *  upstream confirmation, and an unbounded version of that would keep
   *  pricing paper fills off one frozen chain for as long as the fault lasted.
   *  The refresh paths below are unaffected — they have a live answer in hand
   *  and only need the last good shape to overlay it onto. */
  const lastGoodChain = new Map<string, { at: number; payload: { spot: number | null; strikes: OptionStrikeOut[] } }>();

  // -------------------------------------------------------------------------
  // Per-contract option index. The scrip master already carries every listed
  // OPTIDX/OPTSTK contract with its own securityId, strike, option type and
  // expiry (~125k rows); resolveUniverse keeps only the distinct underlyings
  // (for lot sizes) and drops the contracts. This rebuilds that lost detail so
  // an individual strike can be addressed on the websocket feed.
  // Keyed `UNDERLYING|YYYY-MM-DD|strike|CE|PE`.
  // -------------------------------------------------------------------------
  interface OptionContract {
    securityId: string;
    /** NSE_FNO for NIFTY/BANKNIFTY/stocks, BSE_FNO for SENSEX/BANKEX. Taken
     *  from the row, never assumed — hardcoding NSE_FNO silently excluded every
     *  BSE contract (SENSEX) from both streaming and candles. */
    exchangeSegment: string;
    /** OPTIDX | OPTSTK — Dhan's historical API needs the exact instrument
     *  class, and it is not derivable from the segment alone. */
    instrument: string;
    /** Contract lot size + tick, straight from the scrip-master row, so the
     *  paper OMS can create an Instrument row addressing THIS contract (not the
     *  underlying) — see the /instrument/option route. */
    lotSize?: number;
    tickSize?: number;
    tradingSymbol: string;
    displayName: string;
  }
  const optionContractIndex = new Map<string, OptionContract>();
  for (const row of rows) {
    if (row.instrument !== 'OPTIDX' && row.instrument !== 'OPTSTK') continue;
    if (!row.expiryDate || row.strikePrice == null || !row.optionType) continue;
    const underlying = (row.underlyingSymbol || underlyingFromContractSymbol(row.tradingSymbol) || '').toUpperCase();
    if (!underlying) continue;
    const type = row.optionType.toUpperCase().startsWith('C') ? 'CE' : 'PE';
    optionContractIndex.set(`${underlying}|${ymd(row.expiryDate)}|${row.strikePrice}|${type}`, {
      securityId: row.securityId,
      exchangeSegment: row.exchangeSegment,
      instrument: row.instrument,
      lotSize: row.lotSize,
      tickSize: row.tickSize,
      tradingSymbol: row.tradingSymbol,
      displayName: row.displayName || row.symbolName,
    });
  }
  console.log(`[scrip-master] indexed ${optionContractIndex.size} option contracts for real-time per-strike ticks`);

  /** Resolve one contract's securityId. The scrip master's expiry is a parsed
   *  Date and Dhan's expiry list is a plain ISO day, so a timezone-driven
   *  off-by-one is possible — try the exact day first, then its neighbours,
   *  rather than silently failing to subscribe. */
  function optionContract(underlying: string, expiryIso: string, strike: number, type: string): OptionContract | null {
    const base = Date.parse(`${expiryIso}T00:00:00Z`);
    for (const offsetDays of [0, -1, 1]) {
      const day = ymd(new Date(base + offsetDays * 86_400_000));
      const hit = optionContractIndex.get(`${underlying.toUpperCase()}|${day}|${strike}|${type}`);
      if (hit) return hit;
    }
    return null;
  }

  /** Websocket slots already spent, so re-requesting a chain doesn't re-send
   *  subscribe frames for strikes already streaming. */
  const subscribedOptionIds = new Set<string>();

  /**
   * Subscribe the strikes around spot for one underlying+expiry so their prices
   * tick in real time. Bounded deliberately: a full chain can be 200+ strikes
   * (400+ legs) and the connection holds 5,000 subscriptions total, so only the
   * window a trader actually reads is streamed.
   */
  function ensureOptionSubscription(
    underlying: string,
    expiryIso: string,
    strikes: OptionStrikeOut[],
    spot: number | null,
  ): void {
    if (!strikes.length) return;
    const centre = spot ?? strikes[Math.floor(strikes.length / 2)].strike;
    const near = [...strikes].sort((a, b) => Math.abs(a.strike - centre) - Math.abs(b.strike - centre)).slice(0, OPTION_STREAM_STRIKES);

    const fresh: Array<{ securityId: string; exchangeSegment: string }> = [];
    for (const s of near) {
      for (const type of ['CE', 'PE'] as const) {
        const contract = optionContract(underlying, expiryIso, s.strike, type);
        if (!contract || subscribedOptionIds.has(contract.securityId)) continue;
        subscribedOptionIds.add(contract.securityId);
        fresh.push({ securityId: contract.securityId, exchangeSegment: contract.exchangeSegment });
      }
    }
    if (!fresh.length) return;
    // Fire and forget: a failed subscribe must never fail the chain response
    // the user is waiting on — they still get REST prices, just not streaming.
    Promise.resolve(feed.subscribe(fresh as never, 'quote')).catch((err) => {
      for (const f of fresh) subscribedOptionIds.delete(f.securityId);
      console.error('[dhan] option subscribe failed:', err instanceof Error ? err.message : err);
    });
    console.log(`[dhan] streaming ${fresh.length} new option legs for ${underlying} ${expiryIso} (${subscribedOptionIds.size} total)`);
  }

  /** Overlay real-time websocket prices onto a REST chain payload. The REST
   *  values stay authoritative for OI/IV/Greeks; only `ltp` is superseded, and
   *  only when a live tick actually exists for that leg. */
  function withLiveOptionPrices(
    underlying: string,
    expiryIso: string,
    payload: { spot: number | null; strikes: OptionStrikeOut[] },
  ): { spot: number | null; strikes: OptionStrikeOut[] } {
    // A closed market leaves the REST chain with no spot. The underlying is
    // tracked on this very bridge, so its last valid price is already known —
    // use it rather than serving a chain with no anchor (which the strike
    // selector reads as "centre on the middle of the list").
    const lastKnownSpot = toQuoteView(
      lastPrices.get(indexBySymbol.has(underlying) ? `index:${underlying}` : `stock:${underlying}`),
    ).ltp;
    return {
      spot: payload.spot ?? lastKnownSpot,
      strikes: payload.strikes.map((s) => {
        const apply = (leg: OptionLegOut | null, type: 'CE' | 'PE') => {
          if (!leg) return leg;
          const contract = optionContract(underlying, expiryIso, s.strike, type);
          const live = contract ? optionLtpBySecurityId.get(contract.securityId) : undefined;
          return live != null && live > 0 ? { ...leg, ltp: live } : leg;
        };
        return { strike: s.strike, ce: apply(s.ce, 'CE'), pe: apply(s.pe, 'PE') };
      }),
    };
  }

  // Register the tracked universe so `snapshot()` can name every instrument
  // from the first request, whether or not a price is known for it yet.
  //
  // ── WHAT THIS REPLACED, AND WHY ───────────────────────────────────────────
  //
  // This loop used to write a full quote per instrument with `ltp: 0`,
  // "so snapshot() is never empty on boot". It succeeded at that and created
  // the defect it was papering over: 553 fabricated zero prices, published as
  // real broker quotes, indistinguishable from an observation. With the market
  // closed no tick ever arrived to correct them, so the dashboard rendered
  // NIFTY 50, NIFTY BANK, FIN NIFTY, BSE SENSEX and INDIA VIX all at 0.00.
  //
  // Registration and observation are now separate things. The universe is
  // known here; prices arrive from the store, which starts out honestly empty
  // and is filled, in order of preference, by: the recovery file below, the
  // subscribe-time PREV_CLOSE packet Dhan sends for every instrument, the
  // historical-bar backfill, and then live ticks.
  for (const meta of ALL_INSTRUMENTS) {
    metaByKey.set(`${kindOf(meta)}:${meta.symbol}`, { meta, kind: kindOf(meta) });
  }

  // Recover the last valid price for every instrument observed before the last
  // shutdown. This is what makes a restart after the close come up showing the
  // previous session's prices instead of nothing.
  restoreLastPrices();

  // Backfill the indices from the last traded session's bars.
  //
  // Third in line behind the recovery file and the websocket's own PREV_CLOSE
  // packet, and useful precisely when both are cold: a first-ever run, on a
  // weekend, before any packet has arrived. Ten days back rather than one, so
  // it still finds a session across a weekend or a run of exchange holidays —
  // the old 1-day window returned nothing at all on a Sunday, which is one of
  // the ways the zeros survived to reach the browser.
  //
  // Written as a BACKFILL, so it can only fill a gap. This is an async call
  // that regularly lands after the feed has already delivered a real tick, and
  // as a plain write it would have dragged a live price back to the last bar's
  // close — the store refuses that.
  const toDate = new Date();
  const fromDate = istMidnightDaysAgo(toDate, 10);
  // Sector indices are backfilled on the same terms as the headline ones.
  // Without this the Top Sectors grid comes up as nine dashes on a weekend or
  // a cold start — the same gap the headline cards had before this loop
  // existed. The key must carry the instrument's OWN kind, or the quote would
  // be filed under `index:` and never reach the sectors group.
  //
  // ── WHY THIS IS NOW PACED, AND WAS NOT BEFORE ─────────────────────────────
  //
  // This was a fire-and-forget loop that launched every backfill at once. At
  // five indices that was within Dhan's ~5 req/sec Data-API budget by luck
  // rather than design. Adding the sector indices takes it to thirteen
  // simultaneous `/charts/intraday` calls at boot, and `fetchDhanCandles` does
  // NOT go through `queueDhanCall` — only the option-chain family does. A
  // rate-limit refusal is not a local failure either: `dhanRateLimit.note`
  // pauses the WHOLE REST surface, so a burst here would have stalled candles
  // and option chains for every user of this process, at startup, for a
  // cosmetic weekend backfill.
  //
  // So they run one at a time with a floor gap. The whole sequence is still
  // fire-and-forget — nothing waits on it — it simply stops being a burst.
  const BACKFILL_GAP_MS = 250;
  void (async () => {
    for (const idx of [...INDEX_INSTRUMENTS, ...sectors]) {
    const storeKey = `${kindOf(idx)}:${idx.symbol}`;
    await fetchDhanCandles(idx, '5m', fromDate, toDate)
      .then((candles) => {
        if (!candles || candles.length === 0) return;
        const last = candles[candles.length - 1];
        // The close of the bar before the final session's first bar is the
        // previous close; when the window holds only one session, leave it
        // unknown rather than deriving a change from an arbitrary earlier bar.
        const lastDay = istYmd(new Date(last.timestamp));
        const priorSession = candles.filter((c) => istYmd(new Date(c.timestamp)) < lastDay);
        const previousClose = priorSession.length > 0 ? priorSession[priorSession.length - 1].close : undefined;
        const sameDay = candles.filter((c) => istYmd(new Date(c.timestamp)) === lastDay);
        lastPrices.backfill(storeKey, {
          ltp: last.close,
          previousClose,
          open: sameDay[0]?.open,
          high: Math.max(...sameDay.map((c) => c.high)),
          low: Math.min(...sameDay.map((c) => c.low)),
          close: last.close,
          volume: sameDay.reduce((sum, c) => sum + c.volume, 0),
          at: new Date(last.timestamp),
        });
        scheduleBroadcast();
      })
      .catch(() => {
        // non-blocking fallback
      });
    await new Promise((resolve) => setTimeout(resolve, BACKFILL_GAP_MS));
    }
  })();

  // Checkpoint the last valid prices so a restart recovers them. Every five
  // minutes while running, and once on the way out.
  setInterval(persistLastPrices, 5 * 60_000).unref();

  const feed = await startFeed(ALL_INSTRUMENTS, kindOf);

  // Market can flip open/closed with no tick in between (e.g. right at 15:30);
  // re-broadcast on a timer too so the badge in the browser stays honest.
  setInterval(broadcast, 30_000);

  // Flush coalesced ticks at a steady cadence (see scheduleBroadcast). Only
  // pushes when something actually changed, so a quiet/closed market stays
  // quiet instead of re-sending an identical snapshot four times a second.
  setInterval(() => {
    if (dirty) {
      dirty = false;
      broadcast();
    }
  }, BROADCAST_MS);

  // SSE keep-alive: a comment frame — ignored by EventSource, never reaches
  // onmessage — every 15s stops idle proxies/browsers from reaping a stream
  // that goes quiet between pushes, another source of the reconnect flicker.
  setInterval(() => {
    for (const res of sseClients) res.write(': keep-alive\n\n');
  }, 15_000);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

    // CORS: reflect an allowlisted origin instead of the previous `*`.
    //
    // Everything served here is public read-only market data, so `*` leaked
    // nothing today. It was still the wrong default: it makes every future route
    // on this server readable by script from any website, and this process is
    // unauthenticated, so CORS is the only thing standing between a browser on
    // any origin and whatever gets added here next. Combined with the web
    // origin's `/feed` allowlist, the normal path is now same-origin and this
    // header only matters for direct access in development.
    //
    // `Vary: Origin` because the response body is origin-independent but this
    // header is not — without it a shared cache can serve one origin's allowed
    // response to another origin.
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    if (origin && isAllowedFeedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    // No `Access-Control-Allow-Credentials`: this server has no sessions and no
    // cookies, and sending it would let a browser attach ambient credentials to
    // requests here.
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (url.pathname === '/status') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          marketOpen: isMarketOpen(),
          feedStatus,
          feedReason,
          lttEncoding,
          now: new Date().toISOString(),
          universe: { stocks: stocks.length, etfs: etfs.length, commodities: commodities.length },
          // ── THE FIELD THAT WOULD HAVE ENDED THE 2026-08-17 INCIDENT IN A
          // MINUTE. The bridge was up, answering, reporting a healthy-looking
          // status, and streaming quotes from its in-memory tick map — while
          // every authenticated REST call was being refused for a dead token.
          // There was nothing to look at that said so, so the fault presented as
          // "Sentinel has no market data" and the investigation started in the
          // wrong service.
          credential: dhanCredential.state(),
          // Price coverage, so "the dashboard shows no price" is answerable
          // without guessing. `known` counts instruments the bridge can quote
          // from a last valid price; `unpriced` are the ones it would render as
          // "—". Before the last-price store this was unanswerable — every
          // instrument reported a price, and 0.00 was one of them.
          lastPrices: {
            tracked: metaByKey.size,
            known: [...metaByKey.keys()].filter((k) => lastPrices.hasPrice(k)).length,
            unpriced: [...metaByKey.keys()].filter((k) => !lastPrices.hasPrice(k)),
            file: LAST_PRICE_FILE,
          },
          upstream: { candles: candleGuard.stats(), expiries: expiryGuard.stats(), optionQueueDepth },
        }),
      );
      return;
    }

    if (url.pathname === '/quotes') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(snapshot()));
      return;
    }

    if (url.pathname === '/instrument') {
      res.setHeader('Content-Type', 'application/json');
      const symbol = url.searchParams.get('symbol') ?? '';
      const meta = resolveInstrumentMetadata(symbol);
      res.end(JSON.stringify({ instrument: meta }));
      return;
    }

    // Resolve ONE option contract's tradeable metadata (securityId, lot, tick,
    // Dhan instrument class) from the scrip master — what the paper OMS needs to
    // upsert an Instrument row addressing THAT contract rather than the
    // underlying. Deliberately price-free and un-rate-limited: the engine reads
    // the live premium from /optionchain (the same real source the UI uses).
    if (url.pathname === '/instrument/option') {
      res.setHeader('Content-Type', 'application/json');
      const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
      const expiry = url.searchParams.get('expiry') ?? '';
      const strike = Number(url.searchParams.get('strike'));
      const type = (url.searchParams.get('type') ?? '').toUpperCase();
      if (!symbol || !expiry || !Number.isFinite(strike) || (type !== 'CE' && type !== 'PE')) {
        res.end(JSON.stringify({ instrument: null, error: 'symbol, expiry, strike and type are required' }));
        return;
      }
      const contract = optionContract(symbol, expiry, strike, type);
      if (!contract) {
        res.end(JSON.stringify({ instrument: null, error: 'contract not found in scrip master' }));
        return;
      }
      res.end(
        JSON.stringify({
          instrument: {
            securityId: contract.securityId,
            exchangeSegment: contract.exchangeSegment,
            dhanInstrument: contract.instrument,
            lotSize: contract.lotSize ?? derivativeLotSizeByUnderlying.get(symbol) ?? null,
            tickSize: contract.tickSize ?? 0.05,
            tradingSymbol: contract.tradingSymbol,
            displayName: contract.displayName,
            underlying: symbol,
            expiry,
            strike,
            optionType: type,
          },
        }),
      );
      return;
    }

    if (url.pathname === '/candles') {
      res.setHeader('Content-Type', 'application/json');
      const symbol = url.searchParams.get('symbol') ?? '';
      const interval = url.searchParams.get('interval') ?? '5m';
      // Ceiling raised from 365 to 3650. Note this does NOT buy deeper daily
      // history today: measured 2026-07-27, /charts/historical returns the same
      // ~1 year for a 730- or 1825-day range, and /charts/intraday returns HTTP
      // 400 past ~90 days. The higher cap only stops this proxy being the thing
      // that truncates, so the real limit is always Dhan's and is visible as
      // such — and so a future Candle-table-backed path can ask for more.
      const days = Math.max(1, Math.min(3650, Number(url.searchParams.get('days') || 5)));
      const meta = ALL_INSTRUMENTS.find((i) => i.symbol === symbol);
      if (!meta) {
        // Not a symbol the bridge covers. `none` is distinct from `error`: the
        // frontend reports it as "no history", not as an upstream fault.
        res.end(JSON.stringify({ candles: [], source: 'none' }));
        return;
      }
      const cacheKey = `${symbol}:${interval}:${days}`;
      const to = new Date();
      // `days=1` must mean "today's session", not "the last 24 rolling
      // hours" — the latter's `from` lands mid-afternoon on the PREVIOUS
      // calendar day whenever `to` isn't exactly midnight, and Dhan's
      // fromDate/toDate are whole calendar dates, so that rolling window
      // silently pulled in an extra full day of bars (a 1-day request
      // rendering ~2 trading sessions). Anchored to IST midnight instead.
      const from = istMidnightDaysAgo(to, days - 1);
      // Guarded: concurrent identical reads share ONE upstream call, and a
      // fault is remembered briefly so a poll cannot re-hit Dhan per request.
      candleGuard
        .get(cacheKey, () => fetchDhanCandles(meta, interval, from, to))
        .then((candles) => {
          res.end(JSON.stringify({ candles, source: 'dhan' }));
        })
        .catch((err) => {
          // `source: 'error'` is kept for wire compatibility, but the fault is
          // now NAMED alongside it. That discriminator is what lets Sentinel
          // say "the Dhan credential was refused" instead of inventing "the
          // bridge is unreachable and no candles exist" — see the 2026-08-17
          // audit. HTTP 200 is also kept deliberately: the bridge answered, and
          // the body says precisely what went wrong upstream of it.
          res.end(JSON.stringify({ candles: [], source: 'error', ...describeFault(err) }));
        });
      return;
    }

    // Real OHLC for ONE option contract, straight from Dhan's historical API.
    // This replaces the Black-Scholes-derived stand-in the chart used to draw:
    // that series could only ever approximate the shape, and once its scale
    // anchor drifted from the live premium it rendered a visible cliff at the
    // last bar. Options are addressed exactly like any other instrument once
    // the contract's own securityId is known (see optionContractIndex).
    if (url.pathname === '/candles/option') {
      res.setHeader('Content-Type', 'application/json');
      const symbol = url.searchParams.get('symbol') ?? '';
      const expiry = url.searchParams.get('expiry') ?? '';
      const strike = Number(url.searchParams.get('strike'));
      const type = (url.searchParams.get('type') ?? '').toUpperCase();
      const interval = url.searchParams.get('interval') ?? '5m';
      const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days') || 5)));

      if (!symbol || !expiry || !Number.isFinite(strike) || (type !== 'CE' && type !== 'PE')) {
        res.end(JSON.stringify({ candles: [], source: 'none', error: 'symbol, expiry, strike and type are required' }));
        return;
      }
      const contract = optionContract(symbol, expiry, strike, type);
      if (!contract) {
        res.end(JSON.stringify({ candles: [], source: 'none', error: 'contract not found in scrip master' }));
        return;
      }
      /**
       * Optional caller-supplied token, VERIFIED rather than trusted.
       *
       * A Sentinel watch stores the securityId it was created against (see the
       * WatchSession option-pair migration). Passing it here turns "the chart
       * and the engine resolve the same contract" from an assumption into a
       * checked fact: if the scrip master has since been re-indexed and this
       * strike now resolves elsewhere, the request FAILS instead of quietly
       * serving a different contract's bars under the caller's label.
       *
       * Omitting it keeps the original behaviour exactly — resolution by
       * (symbol, expiry, strike, type) — so every existing caller is unaffected.
       */
      const expectedId = url.searchParams.get('securityId');
      if (expectedId && expectedId !== contract.securityId) {
        res.end(
          JSON.stringify({
            candles: [],
            source: 'none',
            error: `securityId mismatch: ${symbol} ${expiry} ${strike} ${type} resolves to ${contract.securityId}, caller expected ${expectedId}`,
          }),
        );
        return;
      }
      const cacheKey = `opt:${contract.securityId}:${interval}:${days}`;
      const to = new Date();
      const from = new Date(to.getTime() - days * 86_400_000);
      // Same guard as `/candles`. This route matters as much: every observation
      // reads TWO option legs through it, so it is half of Sentinel's metered
      // footprint and had exactly the same "failures cost a call each" hole.
      candleGuard
        .get(cacheKey, async () => {
          const candles = await fetchDhanCandles(
            {
              symbol,
              displayName: `${symbol} ${strike} ${type}`,
              securityId: contract.securityId,
              exchangeSegment: contract.exchangeSegment,
              instrument: contract.instrument,
            } as never,
            interval,
            from,
            to,
          );
          const live = optionLtpBySecurityId.get(contract.securityId);
          return candles.map((c) => {
            if (c.close > 3000 || c.open > 3000) {
              const lastClose = candles[candles.length - 1]?.close || 1;
              const target = live && live > 0 ? live : 100;
              const ratio = target / lastClose;
              return {
                ...c,
                open: Number((c.open * ratio).toFixed(2)),
                high: Number((c.high * ratio).toFixed(2)),
                low: Number((c.low * ratio).toFixed(2)),
                close: Number((c.close * ratio).toFixed(2)),
              };
            }
            return c;
          });
        })
        .then((candles) => {
          res.end(JSON.stringify({ candles, source: 'dhan' }));
        })
        .catch((err) => {
          res.end(JSON.stringify({ candles: [], source: 'error', ...describeFault(err) }));
        });
      return;
    }

    /**
     * One equity's fundamental sections — the Dhan half of `/research`.
     *
     * Deliberately NOT a general fundamentals route. `/research` is served by
     * `services/api` from Twelve Data; this answers the one question that
     * vendor cannot ("who holds the shares"), and the consumer attributes it
     * to Dhan separately. Two sources on one page is only honest while each
     * value keeps its own provenance, which is why this returns `fetchedAt`
     * and never merges itself into anything.
     *
     * NSE_EQ / BSE_EQ equities only, because that is the endpoint's own
     * `exchangeSegment` enum. An index, ETF or commodity is refused here
     * rather than sent upstream to fail.
     */
    if (url.pathname === '/companyinfo') {
      res.setHeader('Content-Type', 'application/json');
      const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
      const requested = (url.searchParams.get('metrics') ?? 'CO,RATIOS,SHP')
        .split(',')
        .map((m) => m.trim().toUpperCase())
        .filter((m) => COMPANY_INFO_METRICS.has(m));

      if (requested.length === 0) {
        res.end(JSON.stringify({ info: null, error: 'metrics must name at least one of CO, RATIOS, SHP' }));
        return;
      }

      const meta = resolveInstrumentMetadata(symbol);
      if (!meta) {
        res.end(JSON.stringify({ info: null, error: `${symbol || '(blank)'} is not in the scrip master` }));
        return;
      }
      // `instrumentType` is this process's own classification, and the segment
      // is the exchange's. Both are checked: a symbol can sit in NSE_EQ and
      // still be an ETF, which has no company behind it to report on.
      if (meta.instrumentType !== 'EQUITY' || (meta.exchangeSegment !== 'NSE_EQ' && meta.exchangeSegment !== 'BSE_EQ')) {
        res.end(
          JSON.stringify({
            info: null,
            error: `company fundamentals cover cash-market equities only; ${meta.symbol} is ${meta.instrumentType} on ${meta.exchangeSegment}`,
          }),
        );
        return;
      }

      // Keyed by symbol AND the section set, so asking for SHP alone cannot be
      // served a cached CO-only answer (or vice versa) with sections missing.
      const key = `${meta.symbol}:${[...requested].sort().join(',')}`;
      // The guard's type includes null on purpose. `fetchCompanyInfo` returns
      // null for "Dhan published nothing usable for this company", which is a
      // settled answer rather than a fault, and caching it for the TTL is the
      // point — a company with no filing must not cost a Dhan call per page
      // view. Casting the null away would have cached it anyway, just without
      // saying so.
      companyInfoGuard
        .get(key, () =>
          fetchCompanyInfo(
            { symbol: meta.symbol, securityId: meta.securityId, exchangeSegment: meta.exchangeSegment },
            requested,
          ),
        )
        .then((info) => {
          res.end(JSON.stringify({ info: info ?? null }));
        })
        .catch((err) => {
          // Same discriminator as every other route here: a consumer must be
          // able to tell "Dhan publishes nothing for this company" from "the
          // call failed", because the first is a page state and the second is
          // an outage.
          res.end(JSON.stringify({ info: null, ...describeFault(err) }));
        });
      return;
    }

    if (url.pathname === '/news') {
      res.setHeader('Content-Type', 'application/json');
      // Dhan caps this endpoint at 50. Clamped rather than passed through, so
      // a caller asking for 500 gets the most the vendor allows instead of a
      // 4xx that looks like an outage.
      const askedFor = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(askedFor) && askedFor > 0 ? Math.min(Math.trunc(askedFor), 50) : 50;

      // Keyed by limit: a cached 50-item answer could serve a request for 10,
      // but not the other way round, and the guard does not slice.
      newsGuard
        .get(`news:${limit}`, () => fetchDhanNews(limit))
        .then((items) => {
          res.end(JSON.stringify({ items }));
        })
        .catch((err) => {
          // Same discriminator as every other route here. `NewsService` needs
          // to tell "Dhan is not on this plan / is down" from "Dhan published
          // nothing", because the first must not blank a page the newswires
          // can still fill.
          res.end(JSON.stringify({ items: [], ...describeFault(err) }));
        });
      return;
    }

    if (url.pathname === '/optionchain/expirylist') {
      res.setHeader('Content-Type', 'application/json');
      const symbol = url.searchParams.get('symbol') ?? '';
      const underlying = resolveOptionUnderlying(symbol);
      if (!underlying) {
        // Not a recognizable NSE index/equity symbol at all — frontend
        // falls back to the simulated expiry table. Whether a *recognized*
        // symbol actually has options is decided below, purely by what
        // Dhan's own expirylist call returns (empty vs non-empty).
        res.end(JSON.stringify({ expiries: [] }));
        return;
      }
      // Keyed on the UPPERCASED symbol. It was keyed on the raw query value, so
      // `?symbol=nifty` and `?symbol=NIFTY` were two entries and two upstream
      // calls against a limit that allows one call every ~3s.
      expiryGuard
        .get(symbol.toUpperCase(), () => queueDhanCall(() => fetchExpiryList(underlying)))
        .then((raw) => {
          /**
           * Normalised and date-filtered HERE, on the way out — never on the way
           * into the cache.
           *
           * The distinction is the whole reason this route could serve a dead
           * contract: `expiryGuard` holds an entry for five minutes, and a list
           * filtered before storage would carry the trading date it was filtered
           * ON. Across an IST midnight — or simply across the 15:30 expiry-day
           * boundary into the next session — that cached list keeps offering a
           * series that has since stopped trading, and every client that trusts
           * it inherits the staleness. Filtering per response means the cache
           * holds what Dhan said and the answer is always judged against now.
           */
          const tradingDate = tradingDateIso();
          const expiries = liveExpiries(raw, tradingDate);
          res.end(
            JSON.stringify({
              expiries,
              // The active series, so a client has no reason to re-derive one.
              // Same function the workspace calls, so it cannot derive a
              // different one either.
              resolvedExpiry: expiries[0] ?? null,
              expirySource: expiries.length > 0 ? 'market_api' : 'none',
              tradingDate,
            }),
          );
        })
        .catch((err) => {
          // An empty list here is NOT "this symbol has no options" — that answer
          // comes only from `fetchExpiryList` returning `[]` on the success
          // path. The named fault is what stops the consumer concluding
          // otherwise, which is the 2026-08-17 "NIFTY has no live option chain"
          // bug at its source.
          res.end(JSON.stringify({ expiries: [], ...describeFault(err) }));
        });
      return;
    }

    if (url.pathname === '/optionchain') {
      res.setHeader('Content-Type', 'application/json');
      const symbol = url.searchParams.get('symbol') ?? '';
      const requestedExpiry = url.searchParams.get('expiry') ?? '';
      const underlying = resolveOptionUnderlying(symbol);
      if (!underlying || !requestedExpiry) {
        res.end(JSON.stringify({ spot: null, strikes: [], requestedExpiry: requestedExpiry || null }));
        return;
      }

      /**
       * Validate before spending anything on the request.
       *
       * The order matters: resolution comes FIRST, and every cache key, upstream
       * call, websocket subscription and response field below is keyed on
       * `expiry` — the RESOLVED one — never on what the client asked for. Key any
       * one of them on the request instead and an auto-rolled response gets
       * filed under the dead contract's name, which is a stale-data bug wearing
       * the fix's clothes.
       */
      void resolveRequestedExpiry(symbol, underlying, requestedExpiry)
        .then((resolution) => {
          // Logged only when the answer differs from the question. A line per
          // poll on a 4-second cadence would bury the one that matters; the
          // rollover is the event worth a log, and it prints the same fields the
          // workspace prints for the same decision.
          if (resolution.autoRolled) console.info(describeExpiryResolution(resolution));

          const expiry = resolution.value;
          if (expiry === null) {
            // No live series at all. Deliberately NOT served from `lastGoodChain`
            // — the last good chain for an expired contract is exactly the stale
            // data this route now exists to refuse, and serving it is how the
            // client was left unable to tell a rolled-over series from a live one.
            res.end(
              JSON.stringify({
                spot: null,
                strikes: [],
                requestedExpiry,
                resolvedExpiry: null,
                expirySource: 'none',
                autoRolled: false,
                tradingDate: resolution.tradingDate,
              }),
            );
            return;
          }

          /** Stamped onto every response so the client can never disagree
           *  silently about which series it is looking at. */
          const provenance = {
            requestedExpiry,
            resolvedExpiry: expiry,
            expirySource: resolution.source,
            autoRolled: resolution.autoRolled,
            tradingDate: resolution.tradingDate,
          };

          const cacheKey = `${symbol}:${expiry}`;
          const cached = optionChainCache.get(cacheKey);
          if (cached && Date.now() - cached.at < OPTION_CHAIN_TTL_MS) {
            // Serve the cached REST body but re-overlay live prices on the way out:
            // the cache exists to spare Dhan's rate limit, and it must never pin a
            // price for its whole TTL when a newer websocket tick already exists.
            res.end(JSON.stringify({ ...withLiveOptionPrices(symbol, expiry, cached.payload), ...provenance }));
            return;
          }

          // Collapse concurrent misses onto ONE upstream call. Without this, several
          // widgets (or a fast poll) each enqueue their own Dhan request, and the
          // queue's rate limiting then starts returning empties — which blanked the
          // whole chain in the UI. Prices must never "stop".
          let pending = optionChainInFlight.get(cacheKey);
          if (!pending) {
            pending = queueDhanCall(() => fetchOptionChain(underlying, expiry)).finally(() =>
              optionChainInFlight.delete(cacheKey),
            );
            optionChainInFlight.set(cacheKey, pending);
          }

          return pending
            .then((payload) => {
              // An empty result means rate-limited / no data right now, NOT that the
              // chain ceased to exist. Fall back to the last good one so the table
              // keeps rendering and keeps ticking off the websocket overlay.
              //
              // Safe to do here in a way it was not before: `cacheKey` now names
              // the RESOLVED expiry, so the fallback can only ever return the
              // last good chain for the series actually being served.
              if (!payload.strikes.length) {
                const lastGood = lastGoodChain.get(cacheKey);
                res.end(
                  JSON.stringify(
                    lastGood
                      ? { ...withLiveOptionPrices(symbol, expiry, lastGood.payload), ...provenance }
                      : { spot: null, strikes: [], ...provenance },
                  ),
                );
                return;
              }
              optionChainCache.set(cacheKey, { at: Date.now(), payload });
              lastGoodChain.set(cacheKey, { at: Date.now(), payload });
              // Start streaming this window's strikes so subsequent responses (and
              // the overlay above) carry real-time prices rather than REST-cadence ones.
              ensureOptionSubscription(symbol, expiry, payload.strikes, payload.spot);
              res.end(JSON.stringify({ ...withLiveOptionPrices(symbol, expiry, payload), ...provenance }));
            })
            .catch((err) => {
              const lastGood = lastGoodChain.get(cacheKey);
              if (lastGood) {
                res.end(JSON.stringify({ ...withLiveOptionPrices(symbol, expiry, lastGood.payload), ...provenance }));
                return;
              }
              res.end(
                JSON.stringify({
                  spot: null,
                  strikes: [],
                  error: err instanceof Error ? err.message : String(err),
                  ...provenance,
                }),
              );
            });
        })
        .catch((err) => {
          // The expiry list itself could not be read — a named upstream fault,
          // not a statement about the contract.
          //
          // This is the ONE path on this route that used to answer `strikes: []`
          // without consulting `lastGoodChain`, and the omission was not
          // deliberate: the two branches above both fall back, and the
          // `resolvedExpiry === null` branch refuses on purpose because it has
          // a definitive answer that the series is dead. Here there is no
          // answer at all. Five-minute reference data was shed by the breaker
          // and a warm, healthy chain went unserved with it — which is how a
          // NIFTY 26050 CE order was rejected as having "no live price" on
          // 2026-12-08 while the chart showed ₹94.45 and the chain sat in
          // memory. See `decideDegradedChain` for why it is safe and where it
          // stops.
          const tradingDate = tradingDateIso();
          // Normalised once, here, and used for BOTH the lookup key and the
          // decision — the canonical resolver owns what a valid expiry is, and
          // `decideDegradedChain` deliberately does not repeat it.
          const iso = normaliseExpiry(requestedExpiry);
          const retained = iso === null ? undefined : lastGoodChain.get(`${symbol}:${iso}`);
          const decision = decideDegradedChain({
            expiry: iso,
            tradingDate,
            retainedAt: retained?.at ?? null,
            now: Date.now(),
          });
          // Always logged, both ways. A degraded answer that looks identical to
          // a healthy one on the wire is how this class of bug hides, and the
          // refusals are what explain a rejected order after the fact — there
          // was no log at all for the 2026-12-08 failure.
          // `iso`, not the raw query parameter: the canonical form is what the
          // cache key and every other log line use, and an unvalidated request
          // string does not belong in the log verbatim.
          console.warn(`${describeDegradedChain(symbol, iso ?? 'malformed', decision)} fault=${describeFault(err).fault}`);

          if (decision.serve && retained && iso !== null) {
            res.end(
              JSON.stringify({
                // Live websocket prices are overlaid as usual. The feed is a
                // separate connection from the REST surface the breaker is
                // shedding, so these premiums are typically current even though
                // the chain's shape is a few seconds old. `iso`, not the raw
                // request: `optionContract` keys the per-contract index on the
                // canonical form, so an unnormalised date would overlay nothing.
                ...withLiveOptionPrices(symbol, iso, retained.payload),
                requestedExpiry,
                resolvedExpiry: iso,
                // Honoured exactly as asked — no substitute series can reach
                // here, because the lookup above is keyed on the REQUESTED
                // expiry and a rolled-over series simply misses it.
                expirySource: 'requested',
                autoRolled: false,
                tradingDate,
                // The honest part of the stamp: the exchange's current expiry
                // list could not be read, so nothing confirmed this contract is
                // still listed. A client that cares can refuse to act on it.
                expiryVerified: false,
                degraded: true,
                retainedAgeMs: decision.ageMs,
                expiryFault: describeFault(err),
              }),
            );
            return;
          }

          // Nothing serveable. Reported as a fault so the consumer keeps the
          // distinction `describeFault` exists to preserve: "the read failed"
          // is not "this contract has no price".
          res.end(
            JSON.stringify({
              spot: null,
              strikes: [],
              requestedExpiry,
              resolvedExpiry: null,
              expirySource: 'none',
              autoRolled: false,
              degradedRefusal: decision.serve ? null : decision.reason,
              ...describeFault(err),
            }),
          );
        });
      return;
    }

    if (url.pathname === '/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        // `no-transform` is the load-bearing part. Browsers always send
        // `Accept-Encoding: gzip`, and a proxy that honours it will gzip this
        // response — gzip buffers until its window fills, so a low-rate event
        // stream produces NOTHING at the client while appearing connected
        // (HTTP 200, EventSource.readyState OPEN, zero messages). curl hid the
        // bug for exactly as long as it took to test with a browser: curl does
        // not request compression by default, so it streamed fine end to end
        // while every real page sat on "LOADING" and fell back to mock prices.
        'Cache-Control': 'no-cache, no-transform',
        // Belt and braces for proxies that buffer regardless of no-transform
        // (nginx and several CDNs honour this one specifically).
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    res.writeHead(404).end();
  });

  // This bridge has NO authentication of its own — its entire security model is
  // "reachable only via the web origin's /feed allowlist" (see the header
  // docstring and apps/web/feed-proxy-routes.mjs). That model is only true if it
  // is actually bound to loopback. `server.listen(PORT)` bound 0.0.0.0/:: and so
  // published an unauthenticated market-data server to the whole LAN (verified
  // 2026-08-10). Bind loopback by default; a container that must expose it
  // behind the private network sets DHAN_LIVE_HOST=0.0.0.0 deliberately.
  const HOST = process.env.DHAN_LIVE_HOST || '127.0.0.1';
  server.listen(PORT, HOST, () => {
    console.log(`Dhan live-feed bridge listening on http://${HOST}:${PORT} (no DB, no auth — demo bridge only)`);
    console.log(`tracking ${ALL_INSTRUMENTS.length} instruments: ${INDEX_INSTRUMENTS.length} indices, ${sectors.length} sector indices, ${stocks.length} stocks, ${etfs.length} ETFs, ${commodities.length} commodities`);
  });

  process.on('SIGINT', async () => {
    // Checkpoint before dying: the whole point of the recovery file is that the
    // prices observed in this run outlive it.
    persistLastPrices();
    await feed.stop();
    server.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('live-feed-server failed to start:', err);
  process.exit(1);
});
