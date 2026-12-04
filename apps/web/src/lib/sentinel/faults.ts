import { ApiError } from '@/lib/api';
import { isTransientFault } from './retryPolicy';

/**
 * Why a Sentinel surface has nothing to show.
 *
 * There is deliberately no demo/sample fallback anywhere in Sentinel.
 * Rendering canned DEMO data on failure meant an expired session, an API
 * outage and a dead Sentinel service all looked like a working product — and
 * the banner told every one of them "sign in for live analysis", which was
 * wrong in two cases out of three. Sentinel shows nothing and names the
 * actual fault.
 *
 * Extracted from `useSentinel` so the strategy/watch workspace classifies
 * failures by the same rules rather than growing a second, subtly different
 * copy of the 401/403 distinction below.
 */
export type SentinelUnavailable =
  | { kind: 'unauthenticated' }
  | { kind: 'entitlement-required' }
  | { kind: 'api-unreachable' }
  | { kind: 'service-error'; status: number; message: string; code: SentinelFaultCode | null; needsOperator: boolean };

/**
 * Why a Sentinel call failed, as services/api names it.
 *
 * Mirrors the constants in `services/api/src/sentinel/sentinel.service.ts`.
 *
 * These are a REFINEMENT of `service-error`, not new kinds, and the
 * distinction is deliberate. 401 and 403 are separate kinds below because
 * they need separate *treatment* — they are terminal, they are not retried,
 * and each sends the reader somewhere different. These three share one
 * treatment: the API answered, a retry is already running, and the only thing
 * that differs is what to tell the reader. Promoting them to kinds would make
 * every exhaustive switch in the app restate a behaviour that has not
 * changed, which is how a copy fix turns into a behaviour change nobody asked
 * for.
 */
export type SentinelFaultCode =
  /** Sentinel ran, reached for its sources, and had nothing real to serve. */
  | 'NO_MARKET_DATA'
  /** Nothing answered on port 4010 — refused, or silent past the timeout. */
  | 'SENTINEL_UNREACHABLE'
  /** Sentinel answered with a status services/api could not interpret. */
  | 'SENTINEL_ANSWERED_WITH_ERROR';

const SENTINEL_FAULT_CODES: readonly string[] = [
  'NO_MARKET_DATA',
  'SENTINEL_UNREACHABLE',
  'SENTINEL_ANSWERED_WITH_ERROR',
];

/**
 * The code, when the API sent one this module knows.
 *
 * An unrecognised code is dropped to null rather than carried through: the
 * copy below falls back to wording that is true of EVERY service error, so a
 * code this build has not heard of degrades to something honest instead of
 * being rendered raw at a user.
 */
function sentinelFaultCode(code: string | null): SentinelFaultCode | null {
  return code != null && SENTINEL_FAULT_CODES.includes(code) ? (code as SentinelFaultCode) : null;
}

/**
 * 401 and 403 are NOT the same fault.
 *
 * Both Sentinel controllers put `AuthGuard` before `CapabilityGuard`
 * (services/api/src/sentinel/*.controller.ts) — AuthGuard throws 401 only when
 * there is no valid session; CapabilityGuard throws 403 only once a session
 * already passed AuthGuard and the `sentinel` capability check came back
 * false. A 403 therefore always means "you are signed in, you're just not
 * entitled to Sentinel" — telling that user "Not signed in" sends them nowhere
 * useful, most confusingly right after they believe they *just* activated
 * Sentinel Pro.
 */
export function classifyFault(err: unknown): SentinelUnavailable {
  if (err instanceof ApiError) {
    if (err.status === 401) return { kind: 'unauthenticated' };
    if (err.status === 403) return { kind: 'entitlement-required' };
    // The API is DOWN, and this is the only signal that says so.
    //
    // `/api/*` is a Next rewrite to services/api. When nothing is listening
    // there, Next answers the browser itself with an HTML 500 — the fetch
    // succeeds, so this is an ApiError with a 5xx and no API body behind it
    // (see `isUpstreamUnreachable`). Classified as a service error it would be
    // described as "the API answered and Sentinel returned HTTP 500", which is
    // wrong about both components at once. It matters here more than most
    // places: the launcher force-kills the API, so this is a state the owner
    // reaches by restarting.
    if (err.upstreamUnreachable) return { kind: 'api-unreachable' };
    return {
      kind: 'service-error',
      status: err.status,
      message: err.message,
      code: sentinelFaultCode(err.code),
      needsOperator: err.needsOperator === true,
    };
  }
  // fetch itself threw — services/api is not reachable at NEXT_PUBLIC_API_URL.
  return { kind: 'api-unreachable' };
}

/**
 * Which of the two error states a failure belongs in.
 *
 * ── WHY THIS SPLIT EXISTS ──────────────────────────────────────────────────
 *
 * Every Sentinel surface used to collapse "this failed" into one outcome: an
 * empty state that replaced whatever was there. For the failure Sentinel
 * actually has most often — a 429 from the per-IP rate limiter on a fresh
 * navigation — that meant throwing away a perfectly good workspace to describe
 * a condition that had already expired, with no retry behind it and no way out
 * but a browser reload.
 *
 * `transient` is the inline banner: something failed, a retry is already
 * running, and there is enough on screen to keep working with. `terminal` is
 * the full empty state, and it is reserved for the two cases where a banner
 * would be dishonest:
 *
 *   · retries are exhausted AND nothing is cached — there is genuinely nothing
 *     to show, so "reconnecting…" over an empty page is a spinner with extra
 *     words.
 *   · the fault is not transient at all. 401 and 403 are decisions, not
 *     hiccups (see above). Telling someone whose subscription lapsed that we
 *     are reconnecting is a promise no amount of retrying will keep, so those
 *     surface immediately, cached data or not.
 *
 * ── WHY BOTH `error` AND `failureReason` ───────────────────────────────────
 *
 * React Query publishes `error` only once the retries are EXHAUSTED. Between
 * the first failed attempt and the last one — seconds of backoff, longer when
 * the server sent a `Retry-After` — `error` is still null. Reading only that
 * would leave the UI silent for exactly the window in which the user is
 * deciding whether to reload. `failureReason` is set the moment an attempt
 * fails and cleared on the next success, which is the signal the banner wants;
 * `error` is what distinguishes "still trying" from "gave up".
 */
export interface SplitFault {
  terminal: SentinelUnavailable | null;
  transient: SentinelUnavailable | null;
}

export function splitFault(error: unknown, failureReason: unknown, hasData: boolean): SplitFault {
  const live = error ?? failureReason;
  if (!live) return { terminal: null, transient: null };
  const fault = classifyFault(live);
  const terminal = !isTransientFault(live) || (error != null && !hasData);
  return { terminal: terminal ? fault : null, transient: terminal ? null : fault };
}

/**
 * One sentence naming what actually failed, for surfaces that show a line of
 * text rather than a full empty state. `subject` names the thing that could
 * not be loaded, e.g. "your strategies".
 */
export function faultMessage(fault: SentinelUnavailable, subject: string): string {
  switch (fault.kind) {
    case 'unauthenticated':
      return `Sign in to see ${subject}.`;
    case 'entitlement-required':
      return `${capitalizeFirst(subject)} are part of Sentinel Pro, which this account doesn't have active.`;
    case 'api-unreachable':
      return `The TradeW API could not be reached, so ${subject} could not be loaded.`;
    case 'service-error':
      return `${capitalizeFirst(subject)} could not be loaded (HTTP ${fault.status}: ${fault.message}).`;
  }
}

function capitalizeFirst(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
