/**
 * The shareholding register, from Dhan.
 *
 * ── WHY THIS IS A SEPARATE PORT AND NOT A SECOND `FinancialDataProvider` ───
 *
 * Twelve Data serves every other section of `/research` and publishes no
 * shareholding register at all, so `getOwnership` there throws and the panel
 * has always rendered as unavailable. Dhan's `SHP` metric is the only source in
 * the subscription that answers it.
 *
 * It is NOT registered in `resolveFinancialDataProvider`. That function is a
 * named lookup rather than a chain of fallbacks precisely because
 * `Provenance.source` is a per-value field: a silent swap would relabel every
 * figure on the page. The same reasoning forbids the obvious shortcut here —
 * "try Twelve Data, fall back to Dhan" is that forbidden chain wearing a
 * different hat. So this is a narrow port covering ONE section, chosen by
 * applicability rather than by failure, and it carries its own provenance so
 * two sources on one page each keep their own attribution.
 *
 * ── WHAT IS AND IS NOT VERIFIED ────────────────────────────────────────────
 *
 * The field names below are quoted verbatim from Dhan's published
 * response-parameter table for `SHP`. The SHAPE they sit in is an inference:
 * the endpoint's only published sample shows the `CO` section, so no caller in
 * this repository has seen a real `SHP` payload. Everything here therefore
 * validates rather than assumes, and a response that does not match is
 * reported unavailable instead of being coerced into a register.
 *
 * That posture is the whole point of this file. The page it replaces showed a
 * hardcoded "Promoters 50.13% / FIIs 24.71% / DIIs 15.36%" for every company
 * in the market, which is the exact failure the 2026-07-26 no-fabricated-data
 * rule exists to prevent. A shareholding panel that is wrong is worse than one
 * that is honest about being empty.
 */

import {
  FundamentalsUnavailableError,
  type OwnershipBreakdown,
  type OwnershipSlice,
} from './fundamentals.contract';

/**
 * A source for ONE research section, selected by whether it covers the listing.
 *
 * `covers` lives on the provider because only the provider knows what it can
 * answer for: Dhan resolves symbols against the NSE/BSE scrip master and has no
 * opinion about a US listing. The caller asks instead of hardcoding a list, so
 * adding a second source later does not mean editing the research service.
 */
export interface OwnershipDataProvider {
  /** Vendor id, written into `Provenance.source`. Never a display label. */
  readonly name: string;
  /**
   * True when this source can answer for a listing on `exchange`, spelled as
   * `CompanyProfile.exchange` spells it (the vendor's own string).
   */
  covers(exchange: string): boolean;
  getOwnership(symbol: string): Promise<OwnershipBreakdown>;
}

const BRIDGE_URL = (process.env.DHAN_LIVE_URL || 'http://localhost:4600').replace(/\/$/, '');

/**
 * Shorter than the 8s the news feed gets, because `snapshot()` awaits this
 * inside a `Promise.all` — a slow register must not hold up the statements.
 */
const TIMEOUT_MS = 6_000;

/**
 * The exchanges Dhan's company-info endpoint covers, as Twelve Data spells
 * them in `CompanyProfile.exchange` (confirmed `'NSE'` in the research
 * pipeline's fixture).
 *
 * This list is load-bearing, not decorative. The bridge resolves a BARE ticker
 * against the Indian scrip master, so without this gate a request for NYSE
 * `INFY` — the ADR — would be answered with NSE `INFY`'s register and
 * attributed to the symbol the user searched. `fundamentals.contract.ts` flags
 * that namesake hazard on `SymbolSearchHit` for the same reason.
 */
const COVERED_EXCHANGES = new Set(['NSE', 'BSE']);

/**
 * The four `SHP` keys that are holdings, and the labels they render under.
 *
 * `CHANGE_IN_DII_HOLDING` and `CHANGE_IN_FII_HOLDING` are deliberately absent.
 * They are signed quarter-on-quarter DELTAS in percentage points — the vendor's
 * own sample shows `-0.77` — so mapping one as a holding would put a negative
 * slice in the register. `OwnershipSlice` has no field for a change, and
 * inventing one would be a contract and UI change beyond this section.
 *
 * Order follows Dhan's table, which is also the conventional reading order of
 * an Indian shareholding pattern: promoters, then institutions, then the float.
 */
const HOLDING_KEYS: ReadonlyArray<readonly [key: string, holder: string]> = [
  ['PROMOTER_HOLDING', 'Promoters'],
  ['DII_HOLDING', 'Domestic institutions'],
  ['FII_HOLDING', 'Foreign institutions'],
  ['PUBLIC_HOLDING', 'Public'],
];

/**
 * A plain decimal, with no exponent and no stray text.
 *
 * Validated BEFORE conversion because `Number('')` is `0`, and `Number(' ')`
 * is `0` too: an empty string from the vendor would otherwise become a
 * confident 0% slice. A sign is accepted by the pattern only so that a
 * `CHANGE_IN_*` value leaking in is caught by the range check below and
 * reported, rather than being silently rejected as unparseable.
 */
const DECIMAL = /^-?\d+(?:\.\d+)?$/;

/**
 * The largest total the four categories may sum to before the response is
 * rejected as not-a-percentage-breakdown.
 *
 * It is an UPPER BOUND ONLY, and that asymmetry is deliberate. Dhan's own
 * documented sample sums to 91.30 (55.84 + 20.25 + 7.15 + 8.06), because
 * custodian, government and other holdings are not among the four keys it
 * publishes. A check that required ~100 would therefore reject real data, and
 * one that rescaled to 100 would invent the missing holders' shares and hand
 * them to the promoters. Neither is acceptable; an incomplete register that
 * says what it covers is.
 */
const MAX_PLAUSIBLE_TOTAL = 100.5;

/** What the bridge's `/companyinfo` route answers with. */
interface CompanyInfoResponse {
  info?: {
    symbol?: unknown;
    sections?: Record<string, Record<string, unknown>> | null;
    fetchedAt?: unknown;
  } | null;
  /** Present only on a fault — see the bridge's `describeFault`. */
  fault?: unknown;
  error?: unknown;
}

export class DhanOwnershipProvider implements OwnershipDataProvider {
  readonly name = 'dhan';

  constructor(private readonly bridgeUrl: string = BRIDGE_URL) {}

  covers(exchange: string): boolean {
    return COVERED_EXCHANGES.has(exchange.trim().toUpperCase());
  }

  async getOwnership(symbol: string): Promise<OwnershipBreakdown> {
    const body = await this.read(symbol);

    // The route answers HTTP 200 for three different situations, and they are
    // three different sentences on screen: an outage is temporary, a refusal is
    // about this instrument, and "nothing published" is about this company.
    // Collapsing them is how a page ends up saying "unavailable" for a reason
    // nobody can act on.
    if (body.fault) {
      throw new FundamentalsUnavailableError(
        `the Dhan company-info feed is faulting (${text(body.error) ?? text(body.fault) ?? 'no detail given'})`,
      );
    }
    if (!body.info) {
      const refusal = text(body.error);
      throw new FundamentalsUnavailableError(
        refusal
          ? `Dhan cannot report shareholding for this instrument (${refusal})`
          : `Dhan published no shareholding pattern for ${symbol}`,
      );
    }

    const shp = body.info.sections?.SHP;
    if (!shp || typeof shp !== 'object') {
      throw new FundamentalsUnavailableError(
        `Dhan answered for ${symbol} without a shareholding section`,
      );
    }

    // `fetchedAt` is the bridge's, never this process's clock. The bridge caches
    // a filing for six hours, so stamping "now" here would relabel a six-hour-
    // old register as just-retrieved — the one thing this surface must not do.
    // A response without a usable stamp has a shape we do not understand, so it
    // is refused rather than stamped with a guess.
    const fetchedAt = isoOrNull(text(body.info.fetchedAt));
    if (!fetchedAt) {
      throw new FundamentalsUnavailableError(
        `the Dhan company-info feed returned a shareholding pattern with no retrieval time`,
      );
    }

    const categories = parseHoldings(shp);
    if (categories.length === 0) {
      throw new FundamentalsUnavailableError(
        `Dhan's shareholding pattern for ${symbol} carried no readable holding percentage`,
      );
    }

    const total = categories.reduce((sum, slice) => sum + slice.percent, 0);
    if (total > MAX_PLAUSIBLE_TOTAL) {
      throw new FundamentalsUnavailableError(
        `Dhan's shareholding pattern for ${symbol} sums to ${round(total)}%, which cannot be a share of one register`,
      );
    }
    // Percentages or fractions is not something a single value can settle, and
    // guessing wrong scales the whole panel by 100. Two or more categories that
    // together account for under 1.5% of a company is not a register any listed
    // issuer could have, so it is read as a unit change and refused — never
    // multiplied up, which would be inventing the vendor's intent.
    if (categories.length >= 2 && total < 1.5) {
      throw new FundamentalsUnavailableError(
        `Dhan's shareholding pattern for ${symbol} sums to ${round(total)}, which reads as fractions rather than percentages`,
      );
    }

    // A quarter end is the vendor's own timestamp for the datum, so it fills
    // `sourceTimestamp` as well as `asOf`. When the period is absent or
    // malformed BOTH stay null: `Provenance` documents a null stamp as the
    // honest "the vendor published none", and backfilling it from `fetchedAt`
    // would claim Dhan dated a register it did not date.
    const asOf = quarterEnd(text(shp.REPORTING_PERIOD));

    return {
      symbol,
      asOf,
      categories,
      // Dhan's `SHP` section publishes category totals only — no named
      // holders. Empty is the accurate answer, and `OwnershipPanel` renders
      // the top-holders table only when it is non-empty.
      topHolders: [],
      provenance: { source: this.name, sourceTimestamp: asOf, fetchedAt },
    };
  }

  /** The bridge read, with every failure turned into a stated reason. */
  private async read(symbol: string): Promise<CompanyInfoResponse> {
    const url = `${this.bridgeUrl}/companyinfo?symbol=${encodeURIComponent(symbol)}&metrics=SHP`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, { signal: controller.signal });
    } catch (err) {
      const reason = controller.signal.aborted
        ? `it did not answer within ${TIMEOUT_MS / 1000}s`
        : err instanceof Error
          ? err.message
          : String(err);
      throw new FundamentalsUnavailableError(`the market-data bridge is unreachable (${reason})`);
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 404) {
      // Specifically worth its own sentence: this is what a bridge that has
      // not been restarted since the route was added returns, and the fix is
      // an operator action rather than a wait.
      throw new FundamentalsUnavailableError(
        'the running market-data bridge has no /companyinfo route — it needs restarting on the current build',
      );
    }
    if (!res.ok) {
      throw new FundamentalsUnavailableError(
        `the market-data bridge returned HTTP ${res.status} for the shareholding pattern`,
      );
    }
    try {
      return (await res.json()) as CompanyInfoResponse;
    } catch {
      throw new FundamentalsUnavailableError(
        'the market-data bridge returned a shareholding response that is not JSON',
      );
    }
  }
}

/**
 * The four holdings, dropping anything unreadable rather than zero-filling it.
 *
 * A dropped slice is invisible, which is correct: the register then sums to
 * less and the panel shows what the vendor actually published. A zero-filled
 * slice would be a claim — "foreign institutions hold none of this company" —
 * that nothing in the response supports.
 */
function parseHoldings(section: Record<string, unknown>): OwnershipSlice[] {
  const slices: OwnershipSlice[] = [];
  for (const [key, holder] of HOLDING_KEYS) {
    const raw = text(section[key]);
    if (raw === null || !DECIMAL.test(raw)) continue;
    const percent = Number(raw);
    // A holding outside 0-100 is not a holding. This is also the net that
    // catches a signed `CHANGE_IN_*` value arriving under a holding key.
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    slices.push({ holder, percent });
  }
  return slices;
}

/**
 * `REPORTING_PERIOD` (`YYYYMM`, e.g. `202603`) as the ISO date the register was
 * measured.
 *
 * The month is a quarter END, so the register is as of its last day — the 31st
 * for a March quarter. Returning the 1st instead would date every filing a
 * month early.
 */
function quarterEnd(period: string | null): string | null {
  if (period === null || !/^\d{6}$/.test(period)) return null;
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(4, 6));
  if (year < 2000 || year > 2100 || month < 1 || month > 12) return null;
  // Day 0 of the NEXT month is the last day of this one, and handles leap
  // years without a table.
  const last = new Date(Date.UTC(year, month, 0));
  return last.toISOString().slice(0, 10);
}

/** A string value, trimmed, or null for anything else. Numbers are stringified
 *  because Dhan documents these as strings but a JSON number is still usable. */
function text(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** An ISO timestamp the runtime can actually parse, or null. */
function isoOrNull(value: string | null): string | null {
  if (value === null) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The configured ownership source, or null when none is configured.
 *
 * Null — not a provider — is the default, and that is a safety property rather
 * than a style choice. Every spec that builds `ResearchService` with a fake
 * fundamentals provider would otherwise reach for `localhost:4600`, which on
 * the owner's machine is the live bridge and therefore a real Dhan call against
 * a quota shared by every TradeW user. Opt-in keeps the test suite off the wire.
 */
export function resolveOwnershipProvider(
  name: string | undefined = process.env.RESEARCH_OWNERSHIP_PROVIDER,
): OwnershipDataProvider | null {
  if (!name || name.trim() === '') return null;
  switch (name.trim()) {
    case 'dhan':
      return new DhanOwnershipProvider();
    default:
      throw new FundamentalsUnavailableError(
        `RESEARCH_OWNERSHIP_PROVIDER="${name}" is not an ownership source this build knows`,
      );
  }
}
