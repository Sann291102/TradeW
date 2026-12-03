import { DhanUpstreamError } from './dhan-fault';

/**
 * Stop asking Dhan for data it has just refused to give.
 *
 * ── THE DEFECT THIS EXISTS TO END ─────────────────────────────────────────
 *
 * The option-chain family is rate limited by a FIFO with a floor gap between
 * calls (`queueDhanCall`), which keeps it inside Dhan's documented ceiling.
 * The chart routes never had one, despite `/charts/intraday` being the hotter
 * path — every Sentinel observation reads several series through it, once per
 * symbol, per pass. `UpstreamGuard` dedupes identical concurrent reads and
 * caches each series, but neither of those bounds the rate across DISTINCT
 * keys, and distinct keys are exactly what a multi-symbol scan produces.
 *
 * Observed in the running bridge's log: repeated
 *
 *   /charts/intraday 429 (rate-limit): DH-904 "Too many requests on server
 *   from single user breaching rate limits. Try throttling API calls."
 *
 * alongside, on the chain route, the considerably less friendly
 *
 *   "Too many requests. Further requests may result in the user being
 *   blocked."
 *
 * That second message is why this is not merely a reliability nicety. Once
 * Dhan has said the limit is breached, every further request is both certain
 * to fail AND evidence against the account. The old behaviour was to keep
 * sending them: each caller's read missed the cache, called upstream, got a
 * 429, and the next pass did it again.
 *
 * ── WHY A BREAKER RATHER THAN A FLOOR GAP ─────────────────────────────────
 *
 * A floor gap needs a number, and the right number is Dhan's per-endpoint
 * limit — which is documented inconsistently, differs per route and per
 * subscription, and has changed. A guessed gap is either too slow (throwing
 * away headroom that was paid for) or too fast (the current situation, with a
 * guess that was correct when measured).
 *
 * A breaker needs no number. It reacts to what the vendor actually said, backs
 * off, and recovers on its own. The only tuning is how long to wait, and being
 * wrong about that is cheap in both directions.
 *
 * ── WHAT CALLERS SEE ──────────────────────────────────────────────────────
 *
 * The same `DhanUpstreamError` with kind `rate-limit` they would have got
 * from the live call, so every existing degradation path — the chain's
 * last-good fallback, the chart route's fault body — behaves identically. A
 * caller cannot tell whether the limit was discovered by its own request or
 * remembered from someone else's, and must not care.
 *
 * Deliberately NOT a freshness or correctness change: this makes failing calls
 * fail faster and more quietly. It never substitutes data.
 */

/** How long to hold off after a single rate-limit refusal. */
export const DEFAULT_COOLDOWN_MS = 15_000;

/**
 * The ceiling on backoff. Beyond this, waiting longer stops helping and starts
 * being its own outage: a limit that has not cleared in a minute is a
 * subscription or quota problem, and the right response is to keep failing
 * visibly rather than to go quiet for ten minutes.
 */
export const MAX_COOLDOWN_MS = 60_000;

export interface RateLimitBreakerOptions {
  /** Base hold-off, doubled per consecutive refusal up to `maxCooldownMs`. */
  cooldownMs?: number;
  maxCooldownMs?: number;
  now?: () => number;
}

export class RateLimitBreaker {
  private readonly cooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly now: () => number;

  private openUntil = 0;
  private consecutive = 0;
  private lastMessage: string | null = null;
  /** Which endpoint's refusal opened the breaker. See `noteSuccess`. */
  private openEndpoint: string | null = null;
  /** How many calls were refused locally instead of being sent to Dhan. */
  private shed = 0;

  constructor(options: RateLimitBreakerOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxCooldownMs = options.maxCooldownMs ?? MAX_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Fold in the outcome of an upstream attempt.
   *
   * Only a genuine `rate-limit` kind opens the breaker. An auth fault has its
   * own breaker, and an ordinary upstream error is not evidence about the rate
   * limit — treating every failure as a rate limit would turn one bad symbol
   * into a bridge-wide pause.
   */
  note(error: unknown): void {
    if (error instanceof DhanUpstreamError && error.kind === 'rate-limit') {
      this.consecutive += 1;
      this.lastMessage = error.detail;
      this.openEndpoint = error.endpoint;
      // Exponential, capped. The first refusal is the common case and gets the
      // base wait; a run of them means the budget is genuinely exhausted.
      const wait = Math.min(this.cooldownMs * 2 ** (this.consecutive - 1), this.maxCooldownMs);
      this.openUntil = this.now() + wait;
    }
  }

  /**
   * A successful upstream call on `endpoint`.
   *
   * Clears the backoff immediately rather than decaying it — that endpoint's
   * limit demonstrably is not breached any more, and making recovery gradual
   * would waste headroom that just became available.
   *
   * ── WHY THIS IS SCOPED TO THE ENDPOINT ────────────────────────────────────
   *
   * It did not used to be, and that very nearly made the breaker inert. The
   * reasoning was that Dhan scopes the limit to the USER ("too many requests
   * on server from single user"), so any 200 proves the user's budget is no
   * longer breached.
   *
   * The bridge's own behaviour contradicts that. `/optionchain` is bounded by
   * `queueDhanCall`'s ~3.1 s floor gap and SUCCEEDS; `/charts/intraday` was
   * unbounded and was being refused with DH-904 at the same time. If one
   * user-wide budget were the whole story, the chain reads would have been
   * failing too. They were not, so the refusal that fires on the chart route
   * is not the budget the chain route is spending successfully.
   *
   * Unscoped, a chain success every ~3 s reset `consecutive` to 0 and cleared
   * `openUntil` outright, so a 15-second hold-off on the chart route lasted
   * about three seconds and the exponential backoff could never accumulate.
   *
   * A refusal still opens the breaker for the WHOLE REST surface, which is
   * deliberately conservative: once Dhan has complained, slowing everything
   * is the safe reading. But only the endpoint that was refused can say the
   * refusal is over. Any other endpoint recovers on the cooldown timer, which
   * is what a breaker's half-open state is for.
   */
  noteSuccess(endpoint?: string): void {
    if (endpoint != null && this.openEndpoint != null && endpoint !== this.openEndpoint) return;
    this.consecutive = 0;
    this.openUntil = 0;
    this.lastMessage = null;
    this.openEndpoint = null;
  }

  /** The `isOpen` hook `UpstreamGuard` consults. Null means "go ahead". */
  isOpen = (): DhanUpstreamError | null => {
    if (this.now() >= this.openUntil) return null;
    this.shed += 1;
    const remaining = Math.round((this.openUntil - this.now()) / 1000);
    return new DhanUpstreamError(
      'rate-limit',
      429,
      `Dhan refused the last request as rate-limited${this.lastMessage ? ` (${this.lastMessage})` : ''}. ` +
        `Not sending another for ~${remaining}s — further requests would fail and count against the account.`,
      'rate-limit-breaker',
    );
  };

  get stats(): { open: boolean; consecutive: number; shed: number; openForMs: number } {
    const openForMs = Math.max(0, this.openUntil - this.now());
    return { open: openForMs > 0, consecutive: this.consecutive, shed: this.shed, openForMs };
  }
}
