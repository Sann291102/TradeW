import type { SentinelUnavailable } from './faults';

/**
 * The words on the empty state, kept apart from the component that renders
 * them.
 *
 * It lives here rather than inside `SentinelWorkspace` because this is the
 * part worth testing, and it is pure: a fault in, two strings out, no DOM and
 * no data fetching. The bug that prompted the move was entirely in these
 * strings — a 503 reported as "Sentinel service not connected", beneath
 * advice to check a port that was answering — and none of the copy could be
 * asserted while it was wrapped in a component that pulls in the session
 * store, the poller and the whole dashboard.
 */

export interface FaultCopy {
  title: string;
  detail: string;
  action?: { href: string; label: string };
}

/**
 * What the empty state says. Every branch names the service that actually
 * failed rather than collapsing four different faults into one sentence —
 * see `lib/sentinel/faults.ts` for why 401 and 403 in particular are never
 * merged.
 *
 * Note what these no longer say: "and reload". Nothing here requires one. By
 * the time this card is on screen the retries behind it are exhausted, the
 * poll has backed off to a slower cadence, and it is still running — a service
 * that comes back replaces this card by itself.
 */
export function describeFault(fault: SentinelUnavailable, marketName: string): FaultCopy {
  switch (fault.kind) {
    case 'unauthenticated':
      return {
        title: 'Not signed in',
        detail:
          'Sentinel runs its observation against your account. Sign in to get a live read — no sample analysis is shown in the meantime.',
      };
    case 'entitlement-required':
      // Reachable despite the entitlement gate on the page: a subscription can
      // lapse between the session load and this request. The page-level check
      // will flip to the pricing view on the next session refresh; until then,
      // say what is actually blocking the observation.
      return {
        title: 'Sentinel Pro required',
        detail:
          "You're signed in, but this account doesn't have an active Sentinel Pro subscription — that's what's blocking the observation, not your session.",
      };
    case 'api-unreachable':
      return {
        title: 'API not connected',
        detail: `The TradeW API could not be reached, so no observation could be run for ${marketName}. Sentinel keeps retrying in the background and will pick up on its own once services/api (port 4000) is answering.`,
      };
    case 'service-error': {
      if (fault.status === 429) {
        return {
          title: 'Sentinel is rate limited',
          detail:
            'Too many observation requests reached Sentinel from this network, so it is refusing new ones for a moment. Retries are already backing off and will resume automatically — nothing needs to be done here.',
        };
      }
      // Sentinel ANSWERED, and what it answered was an account of why its own
      // data sources had nothing. Saying "not connected" here contradicts the
      // very message printed underneath it.
      if (fault.code === 'NO_MARKET_DATA') {
        return {
          title: `No live market data for ${marketName}`,
          detail:
            `Sentinel is running and answered this request. What it could not find is the market data. ` +
            `Its own account: ${fault.message}` +
            (fault.needsOperator
              // Sentinel sets this for an unset feed URL as well as for a
              // rejected broker credential, so naming either one here would
              // be a hardcoded diagnosis — the very thing the message above
              // was rewritten to stop. It says only that a person is needed;
              // Sentinel's own account, printed just before it, says why.
              ? ' This one will not clear by itself: someone has to act on the cause named above before any live read can succeed.'
              : ' Retries continue in the background.'),
        };
      }
      // The one case where nothing answered at all, and so the only one where
      // pointing at the service and its port is the right advice.
      if (fault.code === 'SENTINEL_UNREACHABLE') {
        return {
          title: 'Sentinel is not answering',
          detail:
            `Nothing answered on the Sentinel service, so no observation could run for ${marketName} ` +
            `(HTTP ${fault.status}: ${fault.message}). Retries continue in the background. This is the fault ` +
            'where it is worth checking that services/sentinel is running on port 4010.',
        };
      }
      // No code, or one this build does not know. Everything that reaches a
      // `service-error` got an answer from the API, so the wording stays true
      // of all of them and names no component it cannot vouch for.
      return {
        title: 'Sentinel could not complete the observation',
        detail:
          // The status is the API's, not Sentinel's — a 502 here wraps
          // whatever Sentinel said. Attributing it to Sentinel would be a
          // smaller version of the same misattribution this file exists to fix.
          `The API returned HTTP ${fault.status}, so no reading was produced for ` +
          `${marketName} (${fault.message}). Retries continue in the background.`,
      };
    }
  }
}
