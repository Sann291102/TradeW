import {
  clearSession,
  getAccessToken,
  getRefreshTokenValue,
  hasStoredSession,
  writeSession,
} from './session-storage';

export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

/**
 * The token this TAB is signed in with.
 *
 * Reads through `session-storage.ts` rather than localStorage directly. That
 * indirection is the fix for "every tab shows whoever logged in last" — see
 * that file for the full reasoning. Nothing else in the app should touch the
 * storage keys; this module remains the single owner of the credential.
 */
export function getToken() {
  return getAccessToken();
}

export function getRefreshToken() {
  return getRefreshTokenValue();
}

/**
 * A NON-SECRET marker that a session exists, mirrored into a cookie.
 *
 * The credential itself stays in localStorage — that has not changed. But
 * Next middleware runs on the server and cannot read localStorage, so without
 * some server-visible signal the route gate would have to be a client-side
 * redirect, which means rendering the workspace and yanking it away a tick
 * later. This cookie exists purely so the gate can decide before paint.
 *
 * It is deliberately valueless. Forging `tw_auth=1` gets you a workspace shell
 * that 401s on the first API call, because every real authorization decision
 * is still made by the API against the bearer token. Do not put anything in
 * here that would be worth stealing, and do not start trusting it for
 * anything but routing.
 */
export const AUTH_HINT_COOKIE = 'tw_auth';

function setAuthHint(present: boolean) {
  if (typeof document === 'undefined') return;
  document.cookie = present
    ? // Mirrors REFRESH_TOKEN_DAYS (30d) — the window in which a session can
      // still be revived by a refresh, not the 15-minute access token.
      `${AUTH_HINT_COOKIE}=1; path=/; max-age=${60 * 60 * 24 * 30}; SameSite=Lax`
    : `${AUTH_HINT_COOKIE}=; path=/; max-age=0; SameSite=Lax`;
}

export function setSession(accessToken: string, refreshToken?: string) {
  writeSession(accessToken, refreshToken);
  setAuthHint(true);
}

export function setToken(token: string) {
  writeSession(token);
  setAuthHint(true);
}

export function clearToken() {
  clearSession();
  setAuthHint(false);
}

/**
 * Re-assert the routing cookie for a tab that still holds a session.
 *
 * The cookie is device-wide and can be cleared by another tab signing out, or
 * dropped by the browser, while this tab's sessionStorage credential survives.
 * When that happens the middleware bounces an authenticated tab to `/` on its
 * next navigation. Calling this on load repairs the mismatch from the side
 * that actually knows the truth: possession of a token.
 */
export function syncAuthHint() {
  if (getToken()) setAuthHint(true);
}

/**
 * The other half of `syncAuthHint` — drop a routing cookie no session backs.
 *
 * ── THE BUG THIS FIXES ─────────────────────────────────────────────────────
 *
 * The cookie's max-age is 30 days; the access token it stands for lives 15
 * minutes and its refresh token can be revoked or cleared at any point. So the
 * marker routinely outlives the credential — a dev server restart, a cleared
 * localStorage, or simply not returning for a month all leave `tw_auth=1`
 * behind with nothing behind IT.
 *
 * The repair used to run in one direction only. `syncAuthHint` restores a
 * cookie for a tab that still holds a token, and `session-redirect.ts` treats a
 * token without a cookie as stale. Nobody handled cookie WITHOUT token, and
 * that is the case the middleware trusts: it waves the request through to the
 * workspace, `sessionStore.init` finds no token and reports `unauthenticated`,
 * and the shell renders signed-out — the "Guest / Sign in →" sidebar — on a
 * route that is supposed to be gated. Worse, it is sticky: nothing in that path
 * cleared the cookie, so every subsequent visit repeated it for 30 days.
 *
 * The symptom is origin-scoped and therefore reads like an environment
 * difference: whichever origin picked up the cookie (typically localhost during
 * development) walks into the dashboard while a fresh origin correctly shows
 * the landing page. It is the same build in both — only the cookie jar differs.
 *
 * Only ever called when NO credential exists device-wide (see `hasStoredSession`,
 * which peeks rather than claiming). Clearing on this tab's token alone would
 * revoke routing for a session another tab legitimately holds.
 */
export function clearStaleAuthHint() {
  if (!hasStoredSession()) setAuthHint(false);
}

/**
 * The single in-flight refresh, shared by every concurrent caller.
 *
 * ── THE RACE THIS PREVENTS ─────────────────────────────────────────────────
 *
 * `sessionStore.init()` fires `/auth/me` and `/entitlements/me` together in a
 * `Promise.all`. On a page load with an expired 15-minute access token, BOTH
 * come back 401 at essentially the same instant, and each used to call this
 * function independently — two POSTs to `/auth/refresh` carrying the SAME
 * refresh token.
 *
 * Refresh tokens are single-use and rotated: `auth.service.ts` revokes the row
 * the moment it is presented (`refreshToken.update({ revokedAt: new Date() })`)
 * before issuing the replacement. So the first request succeeds and the second
 * presents an already-revoked token, gets 401 "Invalid refresh token", returns
 * false — and `init()`'s catch calls `clearToken()`.
 *
 * The user is signed out at random, on a page load, having done nothing. It is
 * a race, so it is intermittent and looks like flakiness rather than a bug.
 *
 * Sharing one promise means the second caller awaits the first's result and
 * both proceed with the same new token. The slot is released in `finally` so a
 * later expiry can refresh again.
 */
let refreshInFlight: Promise<boolean> | null = null;

async function performRefresh(): Promise<boolean> {
  const refreshToken = getRefreshToken();
  if (!refreshToken) return false;
  const res = await fetch(`${API_URL}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  if (!res.ok) return false;
  const data = await res.json();
  setSession(data.accessToken, data.refreshToken);
  return true;
}

function refreshAccessToken(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = performRefresh()
      .catch(() => false)
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

/**
 * An API call that reached the server and came back non-OK. Carries the HTTP
 * status so callers can tell "not signed in" (401) from "the service behind
 * this route is down" (5xx) — a distinction the UI must surface accurately
 * rather than collapsing every failure into one message. A thrown TypeError
 * (rather than this) means the API itself was unreachable.
 *
 * `retryAfterSeconds` is the server's own instruction for when to come back,
 * read off the `Retry-After` response header. `@nestjs/throttler` sets it on
 * every 429 with the exact number of seconds left in the bucket's window, so a
 * client that honours it stops guessing: retrying earlier can only produce
 * another 429 and burn the budget the retry is waiting for. Null when the
 * header is absent or unparseable — callers fall back to their own backoff.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  /**
   * The server's id for THIS failure, from the `requestId` field the API's
   * AllExceptionsFilter puts on every error body (and its `X-Request-Id`
   * header). It appears verbatim in the API's own log line, so quoting it is
   * the difference between "it said internal server error" and finding the
   * stack trace. Null for a response that predates the filter, or one that
   * never reached the API at all.
   */
  readonly requestId: string | null;
  /**
   * True when the response came from the PROXY, not from services/api.
   *
   * `/api/*` is a Next.js rewrite to services/api (see apps/web/next.config.mjs).
   * When nothing is listening on the far end, Next logs `Failed to proxy ...
   * ECONNREFUSED` and answers the browser with a bare HTML 500 — no JSON, no
   * requestId. That is indistinguishable from an API crash if you only look at
   * the status code, and it is what made "login returns 500" so hard to place:
   * the same 500 also appeared on `/auth/methods` and `/ai/persona/suggestions`,
   * two handlers that return compile-time constants and cannot fail.
   *
   * The tell is the body. Every error services/api produces goes through
   * AllExceptionsFilter, which ALWAYS emits JSON carrying `statusCode` and a
   * `requestId`. So a 5xx whose body is not that shape was never seen by the
   * API at all — the request died in the proxy. Callers use this to name the
   * real fault (the API is not running) instead of blaming the endpoint.
   */
  readonly upstreamUnreachable: boolean;
  /**
   * A stable machine-readable reason some API errors carry beside the
   * message (e.g. `EMAIL_NOT_VERIFIED`, `billing_address_required`,
   * `card_error`), so a screen can react without parsing prose. Null when the
   * body has none.
   */
  code: string | null = null;
  /** Per-field validation messages, when the API sent them (address forms). */
  fields: Record<string, string> | null = null;
  /**
   * True when the API says a human has to act before this can clear.
   *
   * Sentinel's data faults carry it: a rate-limit breaker counting down and an
   * expired broker credential produce the same empty screen, and only this
   * separates "it will come back" from "it will not come back until someone
   * renews a token". Null when the body did not say.
   */
  needsOperator: boolean | null = null;
  constructor(
    message: string,
    status: number,
    retryAfterSeconds: number | null = null,
    requestId: string | null = null,
    upstreamUnreachable = false,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.requestId = requestId;
    this.upstreamUnreachable = upstreamUnreachable;
  }
}

/**
 * `Retry-After` in seconds, per RFC 9110 §10.2.3: either delta-seconds or an
 * HTTP-date. Returns null for anything else, and clamps out negatives so a
 * clock skew on a date-form header cannot produce an instant retry.
 */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * Did this 5xx come from the proxy rather than from services/api?
 *
 * services/api answers every error through AllExceptionsFilter, which always
 * emits a JSON body carrying `statusCode` (and a `requestId`). Next's rewrite
 * proxy, when the upstream refuses the connection, answers with an HTML error
 * page instead — so the parsed body is empty and carries neither field.
 *
 * Restricted to 5xx on purpose: a 4xx never has this ambiguity, and treating a
 * bodyless 404 as "the API is down" would be its own wrong diagnosis.
 */
export function isUpstreamUnreachable(status: number, data: unknown): boolean {
  if (status < 500) return false;
  const body = (data ?? {}) as { statusCode?: unknown; requestId?: unknown; message?: unknown };
  return body.statusCode === undefined && body.requestId === undefined && body.message === undefined;
}

/**
 * The best human-readable sentence available for a non-OK response.
 *
 * The old fallback was the bare string "API request failed", which told a user
 * nothing and told a developer even less — it was equally the message for a
 * wrong password, a 404 from a mistyped API base URL, and an HTML error page
 * from a proxy in front of a dead server. Three different problems with three
 * different fixes, all wearing the same four words.
 *
 * So: use the server's own message when there is one, understanding that Nest
 * speaks in two shapes (`message` is a string for a thrown HttpException and
 * an ARRAY of failed constraints from `ValidationPipe`), and when the body
 * carries nothing usable, say what actually happened — the status, its reason
 * phrase, and the route — rather than inventing a generic failure.
 */
export function describeApiFailure(
  status: number,
  statusText: string,
  path: string,
  data: unknown,
): string {
  const body = (data ?? {}) as { message?: unknown; error?: unknown };
  const { message } = body;

  if (typeof message === 'string' && message.trim()) return message.trim();
  // ValidationPipe: every failed constraint, in the order it was declared.
  if (Array.isArray(message)) {
    const parts = message.filter((m): m is string => typeof m === 'string' && !!m.trim());
    if (parts.length) return parts.join('. ');
  }
  if (typeof body.error === 'string' && body.error.trim()) return body.error.trim();

  // Nothing usable in the body — a non-JSON response (a proxy's HTML error
  // page, an empty 502) or a shape this client does not know. Describe the
  // response itself; it is the only true thing we have.
  const reason = statusText?.trim() ? `${status} ${statusText.trim()}` : String(status);
  return `${path} failed with ${reason}`;
}

function apiError(res: Response, path: string, data: unknown): ApiError {
  const body = (data ?? {}) as { requestId?: string; code?: unknown; fields?: unknown; needsOperator?: unknown };
  const err = new ApiError(
    describeApiFailure(res.status, res.statusText, path, data),
    res.status,
    parseRetryAfter(res.headers?.get?.('Retry-After') ?? null),
    body.requestId || res.headers?.get?.('X-Request-Id') || null,
    isUpstreamUnreachable(res.status, data),
  );
  if (typeof body.code === 'string') err.code = body.code;
  if (typeof body.needsOperator === 'boolean') err.needsOperator = body.needsOperator;
  if (body.fields && typeof body.fields === 'object') err.fields = body.fields as Record<string, string>;
  return err;
}

export async function api(path: string, options: RequestInit = {}) {
  const token = getToken();
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });

  if (res.status === 401 && await refreshAccessToken()) {
    const retryToken = getToken();
    const retry = await fetch(`${API_URL}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(retryToken ? { Authorization: `Bearer ${retryToken}` } : {}),
        ...(options.headers || {}),
      },
    });
    const retryData = await retry.json().catch(() => ({}));
    if (!retry.ok) throw apiError(retry, path, retryData);
    return retryData;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw apiError(res, path, data);
  return data;
}
