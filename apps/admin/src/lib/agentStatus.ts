/**
 * One agent's operational status, derived only from what was measured.
 *
 * The six colours are the console's contract with the operator:
 *
 *   operational   green   did real work inside 24 h, nothing wrong now
 *   processing    cyan    a `thinking` transition, right now
 *   transmitting  blue    a `sending`/`receiving` transition, right now
 *   waiting       amber   queued, or a timed agent overdue against its cadence
 *   failed        red     its latest transition was an error
 *   inactive      grey    no transition in 24 h
 *
 * plus `unknown` (grey, dashed): the whole SYSTEM reported nothing, so this
 * agent's silence is not evidence of anything. The difference matters. An
 * agent that is quiet while its siblings report is inactive. An agent in a
 * system that reports nothing at all is unmeasured.
 *
 * Event-driven agents (`cadenceMs: null`) are never called overdue. The
 * autonomous brain acts only on an accepted candidate, so a day with none is
 * a quiet day, not a fault, and the console must not raise a false alarm.
 */

export type AgentTone =
  | 'operational'
  | 'processing'
  | 'transmitting'
  | 'waiting'
  | 'failed'
  | 'inactive'
  | 'unknown';

export type LiveState = 'queued' | 'thinking' | 'sending' | 'receiving' | 'done' | 'error' | 'idle';

export interface StatusInput {
  /** Current state: a fresh SSE frame if there is one, else the server's recency-window state. */
  state: LiveState;
  /** `lastSeen` from the server (null outside its recency window). */
  lastSeen: string | null;
  /** Latest run in the fetched run list whose `agentsRan` names this agent. */
  lastRunAt: string | null;
  transitions24h: number;
  /** From the topology; null = event-driven. */
  cadenceMs: number | null;
  /** True when ANY agent of the system transitioned in 24 h, or any run exists. */
  systemReporting: boolean;
  now: number;
}

export interface AgentStatus {
  tone: AgentTone;
  label: string;
  /** One sentence saying which measurement produced the tone. */
  reason: string;
  /** Most recent evidence of activity we can see, or null. */
  lastActivityAt: string | null;
}

/** How many intervals a timed agent may miss before it reads as overdue. */
export const OVERDUE_FACTOR = 2.5;

export const TONE_COLOR: Record<AgentTone, string> = {
  operational: 'rgb(52 211 153)',
  processing: 'rgb(34 211 238)',
  transmitting: 'rgb(96 165 250)',
  waiting: 'rgb(240 165 60)',
  failed: 'rgb(239 83 80)',
  inactive: 'rgb(100 116 139)',
  unknown: 'rgb(100 116 139)',
};

export const TONE_LABEL: Record<AgentTone, string> = {
  operational: 'Operational',
  processing: 'Processing',
  transmitting: 'Transmitting',
  waiting: 'Waiting',
  failed: 'Failed',
  inactive: 'Inactive',
  unknown: 'Unknown',
};

function latest(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return new Date(a).getTime() >= new Date(b).getTime() ? a : b;
}

export function deriveAgentStatus(input: StatusInput): AgentStatus {
  const lastActivityAt = latest(input.lastSeen, input.lastRunAt);
  const make = (tone: AgentTone, reason: string): AgentStatus => ({ tone, label: TONE_LABEL[tone], reason, lastActivityAt });

  // A live transition outranks everything: it is the only "right now" fact.
  if (input.state === 'error') return make('failed', 'Its latest transition was an error.');
  if (input.state === 'thinking') return make('processing', 'Reported a thinking transition just now.');
  if (input.state === 'sending' || input.state === 'receiving') {
    return make('transmitting', `Reported a ${input.state} transition just now.`);
  }
  if (input.state === 'queued') return make('waiting', 'Queued behind other work.');

  if (!input.systemReporting) {
    return make('unknown', 'No agent in this system reported anything in 24 h, so this one is not measured.');
  }
  if (input.transitions24h === 0 && !input.lastRunAt) {
    return make('inactive', 'No transition in the last 24 h while other agents in this system reported.');
  }

  if (input.cadenceMs != null) {
    const limit = input.cadenceMs * OVERDUE_FACTOR;
    const age = lastActivityAt ? input.now - new Date(lastActivityAt).getTime() : Number.POSITIVE_INFINITY;
    if (age > limit) {
      const expected = Math.round(input.cadenceMs / 1000);
      return make('waiting', `Overdue: expected every ${expected} s, no activity seen for longer than ${Math.round(limit / 1000)} s.`);
    }
    return make('operational', `On cadence: activity inside its ${Math.round(input.cadenceMs / 1000)} s interval.`);
  }

  return make(
    'operational',
    input.transitions24h > 0
      ? `Event-driven: ${input.transitions24h.toLocaleString()} transitions in 24 h; quiet between triggers is normal.`
      : 'Event-driven: appeared in a recent run; quiet between triggers is normal.',
  );
}

/** True when an SSE state is fresh enough to override the polled one. */
export function isFresh(at: number, now: number, ttlMs: number): boolean {
  return now - at < ttlMs;
}
