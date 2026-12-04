/**
 * Which of the look-alike feed states is this?
 *
 * ## The gap this closes
 *
 * Three different faults presented identically to every operator surface:
 *
 *   · the bridge process is not running;
 *   · the bridge is running but its Dhan WebSocket is down;
 *   · the socket is up and no tick has arrived.
 *
 * All three showed as "no market data", and telling them apart took two timed
 * `curl`s against the bridge by hand. They need three different actions —
 * start the bridge, reconnect or re-authorise Dhan, investigate the
 * subscription — so collapsing them wastes the first hour of every incident.
 *
 * ## Nothing new had to be measured
 *
 * The bridge has published `feedStatus` and `feedReason` on `/status` all
 * along, next to `credential`, the field whose absence made the 2026-08-17
 * incident start in the wrong service. **No consumer in the API ever read
 * them.** `MarketPriceService.feedFreshness` reads `/quotes`, which carries
 * tick timestamps but says nothing about the socket, so the API could measure
 * silence and never its cause.
 *
 * So this is a classification over facts that already exist, not new
 * telemetry.
 *
 * ## Why `unreachable` is separate from `disconnected`
 *
 * The plan asked for three states. There are four, because "disconnected"
 * conflates two faults with different owners: the API cannot reach the bridge
 * at all (the bridge is down, or the URL is wrong), versus the bridge
 * answering that its own upstream socket is not connected. The first is fixed
 * by starting a process, the second by reconnecting a broker session. An
 * operator reading one word should not have to go and find out which.
 *
 * ## It does not decide whether the state is a FAULT
 *
 * `silent` is the normal resting state of a closed market, and this function
 * deliberately does not know the trading calendar. It reports what is true;
 * `FeedHealthService` applies the calendar and decides whether anyone should
 * be told. Folding the two together would make a classifier that cannot be
 * tested without a clock, and an alert that cannot be read without one.
 */

/** What the bridge reports about its own upstream socket. */
export type BridgeFeedStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'stopped' | 'error';

export type FeedHealth =
  /** Socket connected, and a tick arrived inside the allowance. */
  | 'ticking'
  /** Socket connected, and nothing has ticked inside the allowance. */
  | 'silent'
  /** The bridge answered and says its own socket is not connected. */
  | 'disconnected'
  /** The API could not reach the bridge at all. */
  | 'unreachable';

export interface FeedHealthInput {
  now: Date;
  /** False when `/status` could not be read. Everything else is then ignored. */
  bridgeReachable: boolean;
  /** `feedStatus` from the bridge. Null when it did not report one. */
  feedStatus: BridgeFeedStatus | string | null;
  /** `feedReason` from the bridge — a close code or upstream message. */
  feedReason: string | null;
  /** Newest index tick the bridge reported, or null when none carries a stamp. */
  quotedAt: Date | null;
  /** The same allowance the execution freshness gate uses. */
  maxQuoteAgeMs: number;
  /** Whether the bridge holds a Dhan token it believes good. */
  credentialHealthy: boolean | null;
  /** The verbatim upstream rejection, when the token was refused. */
  credentialFault: string | null;
}

export interface FeedHealthRead {
  health: FeedHealth;
  /** One line an operator can act on. States the cause, not just the symptom. */
  detail: string;
  /** Milliseconds since the newest tick, or null when unknown. */
  ageMs: number | null;
  quotedAt: string | null;
  feedStatus: string | null;
  /**
   * Set when the socket is up but the broker token is not — the shape of the
   * 2026-08-17 incident, where every surface looked healthy and every
   * authenticated read was being refused.
   */
  credentialSuspect: boolean;
}

export function classifyFeedHealth(input: FeedHealthInput): FeedHealthRead {
  const ageMs = input.quotedAt == null ? null : Math.max(0, input.now.getTime() - input.quotedAt.getTime());
  const quotedAt = input.quotedAt?.toISOString() ?? null;
  // A healthy socket with a dead token is reported WITH the state rather than
  // instead of it: the socket genuinely is connected, and saying otherwise
  // would send the operator to the wrong fault. It is the explanation for
  // `silent`, not a fifth state.
  const credentialSuspect = input.bridgeReachable && input.credentialHealthy === false;
  const credentialNote = credentialSuspect
    ? ` The bridge also holds NO usable Dhan token${input.credentialFault ? ` (${input.credentialFault})` : ''}, ` +
      'which is very likely the cause rather than a second fault.'
    : '';

  if (!input.bridgeReachable) {
    return {
      health: 'unreachable',
      detail:
        'The live-feed bridge did not answer. Nothing can be said about the market socket from here — ' +
        'this is the bridge process itself, not Dhan. Start it, or check the URL the API is pointed at.',
      ageMs,
      quotedAt,
      feedStatus: null,
      credentialSuspect: false,
    };
  }

  if (input.feedStatus !== 'connected') {
    return {
      health: 'disconnected',
      detail:
        `The bridge is answering and reports its market socket as "${input.feedStatus ?? 'unknown'}"` +
        `${input.feedReason ? ` — ${input.feedReason}` : ''}. The bridge is up; its upstream connection ` +
        `is not, so no new tick can arrive whatever the quote timestamps say.${credentialNote}`,
      ageMs,
      quotedAt,
      feedStatus: input.feedStatus ?? null,
      credentialSuspect,
    };
  }

  // Connected but with no measurable tick age is SILENT, not healthy. The
  // alternative — reading "we could not measure it" as "it is fine" — is how a
  // monitoring gap becomes an outage, which is the same reasoning
  // `assessFreshness` applies when it fails an unknown age.
  if (ageMs == null) {
    return {
      health: 'silent',
      detail:
        'The socket reports connected, but no index quote carries a tick timestamp, so nothing can ' +
        `confirm a tick has ever arrived. Treated as silent rather than healthy.${credentialNote}`,
      ageMs: null,
      quotedAt,
      feedStatus: input.feedStatus,
      credentialSuspect,
    };
  }

  if (ageMs > input.maxQuoteAgeMs) {
    return {
      health: 'silent',
      detail:
        `The socket reports connected and the newest index tick is ${ageMs} ms old, past the ` +
        `${input.maxQuoteAgeMs} ms allowance. The connection is up and nothing is coming down it.` +
        credentialNote,
      ageMs,
      quotedAt,
      feedStatus: input.feedStatus,
      credentialSuspect,
    };
  }

  return {
    health: 'ticking',
    detail: `Connected, newest index tick ${ageMs} ms ago, inside the ${input.maxQuoteAgeMs} ms allowance.`,
    ageMs,
    quotedAt,
    feedStatus: input.feedStatus,
    credentialSuspect,
  };
}
