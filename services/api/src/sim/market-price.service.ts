import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Instrument, InstrumentType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { classifyFeedHealth, type FeedHealthRead } from './feed-health';
import { istDayKey } from './ist-time.util';

const DHAN_LIVE_URL = process.env.DHAN_LIVE_URL || 'http://localhost:4600';
/** Snapshot cache — the OMS may need a price for several orders within the
 *  same request/tick; one bridge call covers all of them (see getSnapshot). */
const QUOTES_CACHE_TTL_MS = 2_000;

export interface LivePrice {
  ltp: number;
  bid: number;
  ask: number;
  marketOpen: boolean;
  /**
   * Spot price of the underlying, for OPTION instruments only.
   *
   * Short-option margin is a fraction of the UNDERLYING notional, not of the
   * premium (see computeMargin in order.service.ts). The option-chain response
   * already carries spot, so surfacing it here avoids a second round trip on
   * the order path.
   */
  underlyingSpot?: number;
  /**
   * The close to measure TODAY'S move against, or `null` when this feed
   * cannot be trusted to supply one right now.
   *
   * Not a raw pass-through of the exchange's `previousClose`: that field is
   * only the session-open mark while `ltp` itself belongs to today's
   * session. `mergeObservation` (packages/market-data) rolls a session only
   * when a VALID price arrives in a later trading day, so before today's
   * first tick — pre-open, a weekend, a holiday, a dead socket — `ltp` is
   * still the last session's close and `previousClose` is the close BEFORE
   * that. Measuring against it there would report the last session's whole
   * move as today's. Each path below applies its own test and reports
   * `null` rather than a close it cannot vouch for; `sessionOpenBasis`
   * (sim/daily-pnl.ts) then falls back to a mark that contributes nothing to
   * Today's P&L.
   */
  previousClose?: number | null;
}

interface BridgeQuote {
  symbol: string;
  ltp: number;
  bid: number;
  ask: number;
  marketStatus: 'open' | 'closed';
  /** The previous session's close as the exchange reported it, `null` when
   *  no valid one has ever been observed. Read together with `session` —
   *  see LivePrice.previousClose for why the pair is needed. */
  previousClose?: number | null;
  /** The IST trading day (YYYY-MM-DD) this quote's `ltp` was observed in,
   *  `null` on a cold start. Same format as `istDayKey`. */
  session?: string | null;
  /**
   * When the bridge last received a tick for this instrument, ISO.
   *
   * The bridge has always sent this; nothing here read it until the autonomous
   * agents needed to know whether the feed was ALIVE as opposed to merely
   * REACHABLE. Those are different questions and the 2026-08-17 incident is
   * what happens when only the second one is asked: the bridge answered every
   * request in ~30 ms while serving a tick map that had stopped advancing
   * because its Dhan credential had expired. See `execution-freshness.ts`.
   *
   * Optional on this interface because it is read defensively — an older
   * bridge, or a quote assembled before this field existed, must degrade to
   * "unknown age" rather than to `new Date(undefined)`.
   */
  updatedAt?: string;
}
/**
 * The subset of the bridge's `/status` body this service reads.
 *
 * Deliberately NOT the whole thing: `/status` also carries the instrument
 * universe, upstream guard statistics and the last-price file path, none of
 * which this is about. `credential` is a state object and carries no token —
 * see `DhanCredentialState`.
 */
interface BridgeStatus {
  marketOpen?: boolean;
  feedStatus?: string | null;
  feedReason?: string | null;
  credential?: { healthy?: boolean; lastFault?: string | null } | null;
}

interface BridgeSnapshot {
  marketOpen: boolean;
  indices: BridgeQuote[];
  stocks: BridgeQuote[];
  etfs: BridgeQuote[];
  commodities: BridgeQuote[];
}
interface BridgeInstrument {
  symbol: string;
  displayName: string;
  tradingSymbol: string;
  exchange: string;
  exchangeSegment: string;
  securityId: string;
  instrumentType: 'INDEX' | 'EQUITY' | 'ETF' | 'COMMODITY_FUT';
  isin: string | null;
  lotSize: number;
  tickSize: number;
  expiryDate: string | null;
}

/** Bridge's finer-grained classification collapses onto Prisma's existing
 *  `InstrumentType` enum (INDEX/OPTION/EQUITY/FUTURE) — ETFs trade like
 *  equities and get no dedicated value; commodity futures are FUTURE. */
const BRIDGE_TO_PRISMA_TYPE: Record<BridgeInstrument['instrumentType'], InstrumentType> = {
  INDEX: 'INDEX',
  EQUITY: 'EQUITY',
  ETF: 'EQUITY',
  COMMODITY_FUT: 'FUTURE',
};

/**
 * Canonical option-contract symbol: `UNDERLYING:YYYYMMDD:STRIKE:CE|PE`
 * (e.g. `NIFTY:20260728:23800:CE`). Colon-delimited because NSE symbols
 * contain letters, digits, `&` and `-` (BAJAJ-AUTO, M&M) but never a colon,
 * so parsing back out is unambiguous. This one string is the OMS's whole
 * option identity — it's what the frontend sends to /sim/orders and what the
 * Instrument row is keyed by, so nothing else in the order flow needs to grow
 * option-specific fields. The frontend builds the identical format in oms.ts.
 */
export interface ParsedOptionSymbol {
  underlying: string;
  expiryIso: string;
  strike: number;
  optionType: 'CE' | 'PE';
}

export function buildOptionSymbol(underlying: string, expiryIso: string, strike: number, optionType: 'CE' | 'PE'): string {
  return `${underlying.toUpperCase()}:${expiryIso.replace(/-/g, '')}:${strike}:${optionType}`;
}

export function parseOptionSymbol(symbol: string): ParsedOptionSymbol | null {
  const parts = symbol.split(':');
  if (parts.length !== 4) return null;
  const [underlying, ymd, strikeStr, type] = parts;
  if (!/^\d{8}$/.test(ymd)) return null;
  if (type !== 'CE' && type !== 'PE') return null;
  const strike = Number(strikeStr);
  if (!Number.isFinite(strike) || strike <= 0) return null;
  return {
    underlying: underlying.toUpperCase(),
    expiryIso: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`,
    strike,
    optionType: type,
  };
}

interface BridgeOptionInstrument {
  securityId: string;
  exchangeSegment: string;
  dhanInstrument: string;
  lotSize: number | null;
  tickSize: number | null;
  tradingSymbol: string;
  displayName: string;
  underlying: string;
  expiry: string;
  strike: number;
  optionType: 'CE' | 'PE';
}

interface BridgeOptionLeg {
  ltp: number;
  bid: number;
  ask: number;
  /** The contract's previous close. The bridge builds this as
   *  `previous_close_price ?? 0`, so 0 means ABSENT, never a real price. */
  previousClose?: number;
}
interface BridgeOptionChain {
  spot: number | null;
  strikes: Array<{ strike: number; ce: BridgeOptionLeg | null; pe: BridgeOptionLeg | null }>;
  /**
   * Why the bridge has nothing, when it has nothing. Present ONLY on the
   * empty-chain responses, and the whole point of reading it here: a shed or
   * refused upstream call is not a fact about the contract, and reporting it
   * as one tells a trader their strike has no price when the market is fine.
   * See `describeFault` in the bridge.
   */
  fault?: 'auth' | 'rate-limit' | 'upstream';
  error?: string;
  /** True when only an operator can clear it — typically a renewed Dhan token. */
  needsOperator?: boolean;
  /**
   * Which series this chain ACTUALLY is.
   *
   * Load-bearing, not informational: the bridge serves the earliest live
   * expiry when the one asked for has expired or is not listed, so this is
   * the only field that says whether the premiums below belong to the
   * contract that was requested. `null` is its "no live series at all".
   * See the series check in `getOptionPrice`.
   */
  resolvedExpiry?: string | null;
  /** True when the chain was served from the bridge's retained copy because the
   *  expiry lookup was shed. The premiums still carry the live websocket
   *  overlay; only the confirmation that the contract is listed is missing. */
  degraded?: boolean;
  /** Why a degraded answer was refused, when one was. */
  degradedRefusal?: string | null;
}

/**
 * The close to measure today's move against, given what session a quote's
 * `ltp` came from: the exchange's `previousClose` only while that session IS
 * today, `null` otherwise. See LivePrice.previousClose for why.
 *
 * Pure, and exported for market-price-session.spec.ts.
 */
export function sessionOpenMarkOf(
  quotedSession: string | null | undefined,
  previousClose: number | null | undefined,
  today: string,
): number | null {
  if (!quotedSession || quotedSession !== today) return null;
  if (previousClose == null || !(previousClose > 0)) return null;
  return previousClose;
}

/**
 * All live pricing and instrument metadata for the paper-trading OMS comes
 * from the standalone Dhan live-feed bridge
 * (services/market-data/scripts/live-feed-server.ts) — the exact same real
 * price source already driving the dashboard, charts and option chain.
 *
 * Deliberately NOT `MarketDataService` / Postgres `Quote`: that table is
 * written by a *different* process (services/market-data's NestJS
 * ingestor), which defaults to a simulated random-walk feed. Filling paper
 * orders against that would silently diverge from the real price the user
 * is looking at on screen — confusing at best, wrong at worst. See
 * MARKET-DATA-ARCHITECTURE.md and DHAN-MARKET-DATA-INTEGRATION.md for why
 * the two pipelines exist; this service intentionally bridges the OMS to
 * the live one, not the simulated one.
 *
 * Postgres `Instrument` rows are still the FK target every Order/Trade/
 * Position references (durable state stays in Postgres) — they're resolved
 * and upserted lazily here, on first use, rather than depending on the
 * manual `scrip:sync` CLI having already covered a given symbol. That CLI's
 * segment-scoped, run-by-hand sync remains useful for other parts of the
 * app; the OMS just doesn't block on it.
 */
@Injectable()
export class MarketPriceService {
  private readonly logger = new Logger(MarketPriceService.name);
  private snapshotCache: { at: number; snapshot: BridgeSnapshot } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private async getSnapshot(): Promise<BridgeSnapshot> {
    if (this.snapshotCache && Date.now() - this.snapshotCache.at < QUOTES_CACHE_TTL_MS) {
      return this.snapshotCache.snapshot;
    }
    const res = await fetch(`${DHAN_LIVE_URL}/quotes`);
    if (!res.ok) throw new Error(`live-feed bridge /quotes returned ${res.status}`);
    const snapshot = (await res.json()) as BridgeSnapshot;
    this.snapshotCache = { at: Date.now(), snapshot };
    return snapshot;
  }

  /**
   * How alive is the feed, right now?
   *
   * Returns the NEWEST tick timestamp across the bridge's index quotes, plus
   * the session flag. The newest rather than the oldest, deliberately: indices
   * that are not trading (a commodity index after its own close, a symbol the
   * subscription budget has not reached) legitimately have old stamps, and
   * taking the minimum would report the feed as dead whenever any one
   * instrument was quiet. The question this answers is "is the socket
   * delivering", and one fresh tick answers it.
   *
   * Indices only, not the whole universe: they tick continuously through the
   * session and are the instruments the agents actually trade the options of.
   *
   * Returns `quotedAt: null` — never a fabricated `new Date()` — when the
   * bridge is unreachable or no quote carries a stamp. `assessFreshness`
   * treats unknown age as a FAILURE, so a monitoring gap refuses the trade
   * rather than silently passing it.
   */
  async feedFreshness(): Promise<{ quotedAt: Date | null; marketOpen: boolean; instruments: number }> {
    let snapshot: BridgeSnapshot;
    try {
      snapshot = await this.getSnapshot();
    } catch (err) {
      this.logger.warn(`feedFreshness: live-feed bridge unreachable — ${(err as Error).message}`);
      return { quotedAt: null, marketOpen: false, instruments: 0 };
    }

    let newest: number | null = null;
    for (const quote of snapshot.indices ?? []) {
      if (!quote.updatedAt) continue;
      const at = Date.parse(quote.updatedAt);
      if (Number.isNaN(at)) continue;
      if (newest == null || at > newest) newest = at;
    }

    return {
      quotedAt: newest == null ? null : new Date(newest),
      marketOpen: snapshot.marketOpen,
      instruments: snapshot.indices?.length ?? 0,
    };
  }

  /**
   * The bridge's own account of its upstream socket, classified.
   *
   * ## Additive, deliberately
   *
   * `feedFreshness` above is left exactly as it is. Its `marketOpen: false` on
   * an unreachable bridge is folded into exit decisions in
   * `position-manager.service.ts`, and `assessFreshness` gains no third check
   * because its first failing check id is persisted as a grouping key. So the
   * new signal is a NEW read rather than a change to the one the gates depend
   * on — a classification nobody trades on cannot break a trade.
   *
   * ## What it adds over tick age alone
   *
   * `/quotes` carries tick timestamps and nothing about the socket, so the
   * API could measure silence and never its cause. `/status` carries
   * `feedStatus`, `feedReason` and `credential` — which have been published all
   * along with no reader in the API. This is the reader.
   *
   * `credential` is a state object, never a token: `healthy`, `source`,
   * `lastFault` and timestamps. No secret crosses this boundary.
   *
   * Not cached. It is read on a slow health timer, not per tick, and a cached
   * health reading is a reading that keeps asserting a socket is up after it
   * has gone.
   *
   * `maxQuoteAgeMs` is REQUIRED and has no default here. The trade gate's
   * allowance answers "may the agent act on this price"; an alert threshold
   * answers "should a human be told". They are different questions with
   * different right answers, and defaulting one to the other here would
   * quietly make them the same. `SimModule` also imports nothing from
   * `paper-execution` — that arrow runs one way only.
   */
  async feedHealth(now: Date, maxQuoteAgeMs: number): Promise<FeedHealthRead> {
    let status: BridgeStatus | null = null;
    try {
      const res = await fetch(`${DHAN_LIVE_URL}/status`);
      if (!res.ok) throw new Error(`live-feed bridge /status returned ${res.status}`);
      status = (await res.json()) as BridgeStatus;
    } catch (err) {
      this.logger.warn(`feedHealth: live-feed bridge unreachable — ${(err as Error).message}`);
    }

    // The tick age comes from the same place every gate reads it, so the health
    // signal and the gate can never disagree about how old a tick is.
    const freshness = status == null ? { quotedAt: null } : await this.feedFreshness();

    return classifyFeedHealth({
      now,
      bridgeReachable: status != null,
      feedStatus: status?.feedStatus ?? null,
      feedReason: status?.feedReason ?? null,
      quotedAt: freshness.quotedAt,
      maxQuoteAgeMs,
      credentialHealthy: status?.credential?.healthy ?? null,
      credentialFault: status?.credential?.lastFault ?? null,
    });
  }

  /** Resolves the Postgres Instrument row for `symbol`, upserting from the
   *  live bridge on first use (or if never resolved before). */
  async resolveInstrument(symbol: string): Promise<Instrument> {
    const key = symbol.toUpperCase();
    const existing = await this.prisma.instrument.findUnique({ where: { symbol: key } });
    if (existing && existing.active) return existing;

    // Option contracts carry their identity in the symbol itself
    // (UNDERLYING:YYYYMMDD:STRIKE:CE|PE) and resolve through the bridge's
    // scrip-master lookup rather than the flat /instrument quote path.
    const option = parseOptionSymbol(key);
    if (option) return this.resolveOptionInstrument(key, option);

    let res: Response;
    try {
      res = await fetch(`${DHAN_LIVE_URL}/instrument?symbol=${encodeURIComponent(key)}`);
    } catch (err) {
      this.logger.error(`resolveInstrument(${key}): live-feed bridge unreachable`, err as Error);
      throw new NotFoundException(`Could not resolve instrument "${key}" — market data is temporarily unavailable`);
    }
    if (!res.ok) throw new NotFoundException(`Could not resolve instrument "${key}" — market data is temporarily unavailable`);
    const { instrument } = (await res.json()) as { instrument: BridgeInstrument | null };
    if (!instrument) throw new NotFoundException(`Unknown instrument "${key}"`);

    const data = {
      displayName: instrument.displayName,
      type: BRIDGE_TO_PRISMA_TYPE[instrument.instrumentType],
      exchange: instrument.exchange,
      lotSize: instrument.lotSize,
      tickSize: instrument.tickSize,
      securityId: instrument.securityId,
      exchangeSegment: instrument.exchangeSegment,
      isin: instrument.isin,
      tradingSymbol: instrument.tradingSymbol,
      active: true,
      metadataSource: 'dhan-live-bridge',
      metadataSyncedAt: new Date(),
    };
    return this.prisma.instrument.upsert({ where: { symbol: key }, create: { symbol: key, ...data }, update: data });
  }

  /** Resolves (and upserts) the Instrument row for one option contract from
   *  the bridge's scrip-master lookup. Priced later, live, by getOptionPrice. */
  private async resolveOptionInstrument(canonicalSymbol: string, parsed: ParsedOptionSymbol): Promise<Instrument> {
    const query =
      `symbol=${encodeURIComponent(parsed.underlying)}&expiry=${parsed.expiryIso}` +
      `&strike=${parsed.strike}&type=${parsed.optionType}`;
    let res: Response;
    try {
      res = await fetch(`${DHAN_LIVE_URL}/instrument/option?${query}`);
    } catch (err) {
      this.logger.error(`resolveOptionInstrument(${canonicalSymbol}): live-feed bridge unreachable`, err as Error);
      throw new NotFoundException(`Could not resolve option contract "${canonicalSymbol}" — market data is temporarily unavailable`);
    }
    if (!res.ok) throw new NotFoundException(`Could not resolve option contract "${canonicalSymbol}" — market data is temporarily unavailable`);
    const { instrument } = (await res.json()) as { instrument: BridgeOptionInstrument | null };
    if (!instrument) throw new NotFoundException(`Unknown option contract "${canonicalSymbol}"`);

    const exchange = instrument.exchangeSegment.startsWith('BSE')
      ? 'BSE'
      : instrument.exchangeSegment.startsWith('MCX')
        ? 'MCX'
        : 'NSE';
    // Dhan's scrip-master tick is in paise (5 -> ₹0.05); normalise to rupees so
    // the ticket's limit-price step and rounding are sane.
    const tickSize = instrument.tickSize != null && instrument.tickSize >= 1 ? instrument.tickSize / 100 : instrument.tickSize ?? 0.05;
    const data = {
      displayName: instrument.displayName,
      type: 'OPTION' as InstrumentType,
      exchange,
      underlying: instrument.underlying,
      expiryDate: new Date(`${instrument.expiry}T00:00:00Z`),
      strikePrice: instrument.strike,
      optionType: instrument.optionType,
      lotSize: instrument.lotSize ?? 1,
      tickSize,
      securityId: instrument.securityId,
      exchangeSegment: instrument.exchangeSegment,
      dhanInstrument: instrument.dhanInstrument,
      tradingSymbol: instrument.tradingSymbol,
      active: true,
      metadataSource: 'dhan-live-bridge',
      metadataSyncedAt: new Date(),
    };
    return this.prisma.instrument.upsert({ where: { symbol: canonicalSymbol }, create: { symbol: canonicalSymbol, ...data }, update: data });
  }

  /** Live LTP/bid/ask for an already-resolved instrument. */
  async getPrice(instrument: Instrument): Promise<LivePrice> {
    if (instrument.type === 'OPTION') return this.getOptionPrice(instrument);
    let snapshot: BridgeSnapshot;
    try {
      snapshot = await this.getSnapshot();
    } catch (err) {
      this.logger.error(`getPrice(${instrument.symbol}): live-feed bridge unreachable`, err as Error);
      throw new NotFoundException('Market data is temporarily unavailable — try again shortly');
    }
    const all = [...snapshot.indices, ...snapshot.stocks, ...snapshot.etfs, ...snapshot.commodities];
    const quote = all.find((q) => q.symbol === instrument.symbol);
    if (!quote) throw new NotFoundException(`No live quote for "${instrument.symbol}" right now`);
    return {
      ltp: quote.ltp,
      // Dhan's quote-mode ticks frequently carry bid=ask=0 (no depth in this
      // mode, especially after hours) — fall back to a small synthetic
      // spread around LTP so LIMIT/SL fill logic always has something
      // sensible to compare against, rather than treating 0 as a real,
      // crossable price.
      bid: quote.bid > 0 ? quote.bid : quote.ltp * 0.9995,
      ask: quote.ask > 0 ? quote.ask : quote.ltp * 1.0005,
      marketOpen: quote.marketStatus === 'open',
      // Only while `ltp` itself belongs to today's session — see
      // LivePrice.previousClose. An older `session` means no valid tick has
      // arrived today, so `ltp` IS a previous session's close and there is no
      // "today's move" to measure.
      previousClose: sessionOpenMarkOf(quote.session, quote.previousClose, istDayKey(new Date())),
    };
  }

  /** Live premium for one option contract, read from the SAME bridge
   *  /optionchain the Option Chain table and the chart use — so a paper fill
   *  can never diverge from the price the user is looking at. */
  private async getOptionPrice(instrument: Instrument): Promise<LivePrice> {
    if (!instrument.underlying || !instrument.expiryDate || instrument.strikePrice == null || !instrument.optionType) {
      throw new NotFoundException(`Option contract "${instrument.symbol}" is missing its contract details`);
    }
    /**
     * This contract's expiry, read from its canonical symbol first.
     *
     * `UNDERLYING:YYYYMMDD:STRIKE:CE|PE` states the expiry unambiguously, as a
     * calendar date. The stored `expiryDate` is a TIMESTAMP, and which instant
     * it holds depends on which writer set it: the scrip-master importer
     * builds it with `new Date(v)` over a provider string, and V8 reads a
     * non-ISO string as LOCAL time — so on an IST host its midnight is 18:30Z
     * the day before and `toISOString()` reads a day early. `SquareOffService`
     * takes this same precedence for the same reason, because reading it
     * wrongly by a day would settle a contract that is still trading.
     *
     * Load-bearing here, not merely tidier. The bridge's auto-roll used to
     * absorb a day-early request silently — it would resolve the real series
     * and serve it — so the series check below would turn that quiet
     * correction into a permanent refusal of a perfectly live contract. One
     * value feeds both the request and the comparison, so the two cannot
     * disagree.
     */
    const expiryIso = parseOptionSymbol(instrument.symbol)?.expiryIso ?? instrument.expiryDate.toISOString().slice(0, 10);
    const strike = Number(instrument.strikePrice);
    const type = instrument.optionType === 'CE' ? 'CE' : 'PE';
    const query = `symbol=${encodeURIComponent(instrument.underlying)}&expiry=${expiryIso}`;

    let chain: BridgeOptionChain;
    try {
      const res = await fetch(`${DHAN_LIVE_URL}/optionchain?${query}`);
      if (!res.ok) throw new Error(`optionchain returned ${res.status}`);
      chain = (await res.json()) as BridgeOptionChain;
    } catch (err) {
      this.logger.error(`getOptionPrice(${instrument.symbol}): option chain unreachable`, err as Error);
      throw new NotFoundException('Market data is temporarily unavailable — try again shortly');
    }

    /**
     * Is this chain even about the contract we asked for?
     *
     * ── THE HOLE THIS CLOSES ──────────────────────────────────────────────
     *
     * The bridge does not promise the series it was asked for. It validates
     * the request against the live expiry list and, when the request names a
     * series that has expired or is not listed, it serves the earliest LIVE
     * one instead and says so — `resolvedExpiry`, `autoRolled`; see
     * `resolveRequestedExpiry` in live-feed-server.ts. That auto-roll exists
     * for the workspace, where showing next week's chain beats showing an
     * empty one, and it is reported rather than silent precisely so a
     * consumer can refuse it.
     *
     * Nothing here read it. So the morning after an expiry, a resting order
     * on the dead series was priced against NEXT week's chain: the same
     * strike is listed there at a quite different premium, the lookup below
     * found it, and the paper fill went through at it. The position then
     * carried a price its own contract never traded at — along with a
     * `previousClose` and an `underlyingSpot` from the wrong series.
     *
     * Checked BEFORE the strike lookup, because on a rolled chain that
     * lookup SUCCEEDS. That success is the bug. The fault and empty-chain
     * branches below are about a chain that is missing, which is a different
     * thing and keeps its own words.
     *
     * Compared against `expiryIso` — this contract's own expiry, from its
     * Instrument row — rather than against the bridge's `autoRolled` flag.
     * The question is not whether the bridge substituted something; it is
     * whether these premiums describe THIS contract, and the two expiries
     * are the only honest way to ask it. Both are canonical ISO
     * `YYYY-MM-DD`: `expiryIso` from a Date, `resolvedExpiry` from
     * `resolveActiveExpiry`, which normalises before it answers.
     *
     * A missing `resolvedExpiry` proves nothing either way, so it is NOT
     * treated as a mismatch — an older bridge would otherwise be unable to
     * fill any option order at all. It is logged where the price is
     * returned, below, because an unverified series is worth a line next to
     * the fill it produced. `null` is the bridge's "no live series", which
     * belongs to the empty-chain branch that says so in plain words.
     *
     * Also `NotFoundException`, like every refusal here, so the matching
     * engine leaves a resting order resting and retries next tick. For a
     * rolled series that retry will keep failing, which is correct: the
     * contract is gone, and an order on it must not fill. Expired POSITIONS
     * are not stranded by this — `SquareOffService.settle` cash-settles them
     * at intrinsic value against the UNDERLYING's close and never reads the
     * option chain.
     */
    if (typeof chain.resolvedExpiry === 'string' && chain.resolvedExpiry !== expiryIso) {
      this.logger.warn(
        `getOptionPrice(${instrument.symbol}): asked for ${expiryIso}, the bridge served ${chain.resolvedExpiry} — ` +
          'refusing to price one series off another',
      );
      throw new NotFoundException(
        `${instrument.displayName} is no longer on the live option chain — the feed has rolled to the ` +
          `${chain.resolvedExpiry} series, and a premium from another expiry is not this contract's price.`,
      );
    }

    /**
     * Four different situations used to share one message.
     *
     * "No live price for NIFTY 08 DEC 26050 CALL right now" is a statement
     * about the CONTRACT, and it is true in exactly one of the cases below.
     * In the others it is false and actively misleading: on 2026-12-08 a
     * trader was told it while the chain was healthy and cached and the chart
     * was showing ₹94.45 — the bridge had merely shed a reference-data call
     * for a few seconds. Someone reading that message reasonably concludes
     * the strike is untradeable and goes looking at their strikes, which is
     * the wrong place entirely.
     *
     * So each case now says what actually happened, and the two transient
     * ones say they are transient. The exception class is deliberately
     * unchanged — the matching engine leaves a resting order alone and retries
     * it next tick on any throw from here (see matching-engine.service.ts),
     * and that is the right behaviour for every case below.
     */
    const row = chain.strikes?.find((s) => Math.abs(s.strike - strike) < 0.001);
    const leg = type === 'CE' ? row?.ce : row?.pe;

    if (!leg || !(leg.ltp > 0)) {
      // Logged on every branch. There was no log at all for this throw before,
      // which is why the 2026-12-08 rejection had to be diagnosed from the
      // bridge's counters rather than from the service that refused the order.
      const where = `getOptionPrice(${instrument.symbol})`;

      if (chain.fault || chain.error) {
        this.logger.warn(
          `${where}: upstream fault from the live-feed bridge — ` +
            `fault=${chain.fault ?? 'unknown'} needsOperator=${chain.needsOperator ?? false} ` +
            `refusal=${chain.degradedRefusal ?? 'none'} detail=${chain.error ?? ''}`,
        );
        throw new NotFoundException(
          chain.needsOperator
            ? `The market-data feed needs attention before ${instrument.displayName} can be priced — the Dhan connection was refused.`
            : `The market-data feed is catching up and did not price ${instrument.displayName} in time — try again in a few seconds.`,
        );
      }

      if (!chain.strikes?.length) {
        // No fault, and the bridge still had nothing. `resolvedExpiry: null` is
        // its definitive "no live series for this underlying"; anything else is
        // a momentary empty.
        const dead = chain.resolvedExpiry === null;
        this.logger.warn(`${where}: empty chain for ${expiryIso}, resolvedExpiry=${chain.resolvedExpiry ?? 'null'}`);
        throw new NotFoundException(
          dead
            ? `${instrument.displayName} is not a live contract — its series has no expiry still trading.`
            : `No option chain for ${instrument.underlying} ${expiryIso} right now — try again in a few seconds.`,
        );
      }

      if (!leg) {
        this.logger.warn(`${where}: strike ${strike} ${type} absent from a chain of ${chain.strikes.length} strikes`);
        throw new NotFoundException(
          `${instrument.displayName} is not in the live option chain for ${instrument.underlying} ${expiryIso}.`,
        );
      }

      // The one case the old message was right about: a real, listed, but
      // illiquid strike with no premium. Reject rather than fill at ₹0.
      this.logger.warn(`${where}: strike is listed but has no premium (ltp=${leg.ltp})`);
      throw new NotFoundException(`No live price for ${instrument.displayName} right now — it has not traded today.`);
    }

    if (chain.degraded) {
      // Served from the bridge's retained chain: the premium carries the live
      // websocket overlay, but nothing confirmed the contract is still listed.
      // Worth a line next to the fill it priced.
      this.logger.warn(`getOptionPrice(${instrument.symbol}): priced from a degraded chain (expiry unverified)`);
    }

    if (chain.resolvedExpiry == null) {
      // About to price a chain that never said which series it is, so the
      // check above could not run. The bridge in this repo stamps every
      // response that carries strikes, so this means something else answered
      // `/optionchain` — and an unverified series is worth a line next to the
      // fill it priced, for the same reason `degraded` is.
      this.logger.warn(`getOptionPrice(${instrument.symbol}): chain named no series — priced ${expiryIso} unverified`);
    }

    let marketOpen = false;
    // The session THIS CONTRACT'S underlying last ticked in — the session test
    // for `previousClose` below. A contract and its underlying trade in the
    // same session on the same venue, and the chain publishes no session of
    // its own, so the underlying's is the honest proxy. `null` when the
    // underlying is not tracked on the bridge, which makes the close unusable
    // and the position's contribution to today zero.
    let underlyingSession: string | null = null;
    try {
      const snapshot = await this.getSnapshot();
      marketOpen = snapshot.marketOpen;
      const all = [...snapshot.indices, ...snapshot.stocks, ...snapshot.etfs, ...snapshot.commodities];
      underlyingSession = all.find((q) => q.symbol === instrument.underlying)?.session ?? null;
    } catch {
      // Non-fatal: a missing market-open flag must not block a placeable order;
      // the matching engine's own market-hours guard is the authority anyway.
    }
    return {
      ltp: leg.ltp,
      bid: leg.bid > 0 ? leg.bid : leg.ltp * 0.9995,
      ask: leg.ask > 0 ? leg.ask : leg.ltp * 1.0005,
      marketOpen,
      // Carried through for short-option margin. `chain.spot` is the same
      // underlying price the Option Chain table displays, so the margin a
      // trader is charged is derived from the number on their screen.
      underlyingSpot: chain.spot != null && chain.spot > 0 ? chain.spot : undefined,
      // Same session test as the snapshot path, against the underlying's
      // session. It would be tempting to skip it: `toLegOut` sets a leg's
      // `ltp` TO its previous close when the contract has not printed a trade
      // in the session, which would make mark and close coincide and the
      // contribution zero on its own. But `withLiveOptionPrices` then
      // OVERRIDES that `ltp` with the last price the websocket streamed for
      // the contract, which survives the weekend — so without this test an
      // option position would report Friday's move as today's from Friday's
      // close until Monday's first tick, while every equity row correctly
      // reported nothing. 0 is the bridge's absent value for the close
      // (`previous_close_price ?? 0`), never a real premium.
      previousClose: sessionOpenMarkOf(underlyingSession, leg.previousClose, istDayKey(new Date())),
    };
  }
}
