/**
 * Was the stack OFF, or was it broken?
 *
 * ## The gap this closes
 *
 * `AutonomousScan` shows activity on only nine days since September. Every one
 * of those gaps looked identical to the real outage this audit eventually
 * found, and there was no way to tell them apart, so each had to be
 * investigated from scratch — which is how weeks went by with a dead feed
 * hiding among days the machine was simply switched off.
 *
 * Nothing in the system recorded that the process had started. So this writes
 * two rows per run and reads them back as a list of runs with the gaps between
 * them named.
 *
 * ## Why "last seen" carries the weight, not the stop row
 *
 * The obvious design is start/stop, and on this machine it does not work.
 * `scripts/start-all-with-tunnels.mjs` stops the API with
 * `taskkill /F /PID <pid> /T` — a force kill, which on Windows delivers **no
 * signal at all**, so `onModuleDestroy` never runs and no stop row is ever
 * written. Both `.logs/api.log` and `.logs/api.prev.log` confirm it: zero
 * occurrences of SIGTERM, SIGINT or any shutdown line, and the previous log
 * ends mid-build. The launcher also force-kills at startup, so this is the
 * normal path and not an edge case.
 *
 * A missing stop row therefore means almost nothing. What answers the question
 * is **when the previous run was last demonstrably alive**, and that already
 * exists: `JobLease.renewedAt` is rewritten every 10 seconds by whichever
 * process holds a job. This service registers `RUNTIME_HEARTBEAT_JOB`
 * unconditionally for exactly that purpose, so the heartbeat survives every
 * trading flag being off — a liveness check gated on a trading flag cannot
 * tell you why trading is not happening.
 *
 * It is ONE DEDICATED ROW and not a maximum across the table, because the API
 * is not the only writer: `services/sentinel-py/app/core/lease.py` is a port
 * of the same mechanism running in a separate Python process. A maximum would
 * read sentinel-py's heartbeat whenever it outlived the API, so an API that
 * had been down for days would report an off-interval of seconds — worse than
 * reporting nothing.
 *
 * `LeaderElectionService` reads that row once at boot, before it registers
 * anything, because its own upsert sets `renewedAt = NOW()` on takeover and
 * would destroy the very value being read.
 *
 * Each run therefore records, at boot, when the *previous* run was last alive.
 * That makes the trail self-contained in `AuditEvent`: the lease row is read
 * once and the answer is persisted, rather than being recomputed later from a
 * row that has since been overwritten.
 *
 * ## Three endings, and none of them is "crashed"
 *
 * A run ends `running`, `stopped-cleanly` or `no-stop-recorded`. The third is
 * not a crash — on this machine it is what a perfectly ordinary restart looks
 * like. Rendering it as a crash would replace one unexplained gap with one
 * fabricated incident, which is worse.
 *
 * ## What this cannot see
 *
 * A **sleep or hibernate inside a run** is invisible here. The process is not
 * killed, so there is one start, no stop, and nothing marks the hours in
 * between. That is why no run reports a derived "up for N hours": the
 * difference between two wall-clock stamps is not time spent running. Only
 * `startedAt` and the measured `lastSeenAt` are reported, both of which are
 * instants that were actually observed.
 *
 * Runs before this ships have no markers at all, so the September–December
 * gaps the audit lists are **not** explained retroactively. They stay
 * `unknown`, which is the true answer.
 *
 * ## Event-name constraints
 *
 * `AuthAnomalyPerceptor.sense` selects audit rows with
 * `eventType: { contains: 'fail' }` — a SUBSTRING match — and turns the count
 * into an authentication-anomaly percept. An event named `...start-failed`
 * would therefore be read as credential stuffing. A test pins that no name
 * here matches `/fail/i`, because a comment would not stop the next name.
 *
 * The names also land in `graph.projection`'s existing classifiers, which is
 * deliberate: `/boot|startup|shutdown|.../` makes them `deployment` nodes on
 * the system graph for free, and neither matches the security pattern, so
 * neither is miscoloured as a security event.
 */

/** A process reached `listen()`. */
export const RUNTIME_STARTED = 'runtime.startup';
/** A process was given the chance to say goodbye. Rare here — see the note. */
export const RUNTIME_STOPPED = 'runtime.shutdown';

export const RUNTIME_EVENT_TYPES: readonly string[] = [RUNTIME_STARTED, RUNTIME_STOPPED];

/** One `AuditEvent` row, narrowed to what this file reads. */
export interface RuntimeMarkerRow {
  eventType: string;
  createdAt: Date;
  metadata: unknown;
}

export type RunEnding =
  /** This is the process answering the question. */
  | { kind: 'running' }
  /** A shutdown row paired to this run BY BOOT ID, not by time order. */
  | { kind: 'stopped-cleanly'; at: Date }
  /**
   * No shutdown row. A force kill, a crash, or the power going out — this
   * does not distinguish them, and must not be read as any one of them.
   * `lastSeenAt` is the last instant the run was demonstrably alive, as the
   * NEXT run measured it at its own boot. Null when no later run recorded it.
   */
  | { kind: 'no-stop-recorded'; lastSeenAt: Date | null };

export interface RuntimeRun {
  bootId: string;
  startedAt: Date;
  ending: RunEnding;
  /**
   * How long nothing was running before this run began, in ms — measured from
   * the previous run's end to this run's start. Null when the previous run's
   * end is unknown, or when this is the first run on record.
   */
  offForMsBefore: number | null;
  /** Resolved background-loop flags, as booleans. Never env values. */
  loops: Record<string, boolean>;
  version: string | null;
  pid: number | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** The instant a run stopped being alive, as far as anything measured. */
function endOf(run: RuntimeRun): Date | null {
  if (run.ending.kind === 'stopped-cleanly') return run.ending.at;
  if (run.ending.kind === 'no-stop-recorded') return run.ending.lastSeenAt;
  return null; // still running — it has no end
}

/**
 * Turn the raw marker rows into runs, newest first.
 *
 * `currentBootId` is this process's own id. It is what makes `running`
 * measured rather than assumed: the newest start row is NOT necessarily the
 * live run (a start write can fail while the process goes on serving), so the
 * live run is identified by the id of the process doing the reading.
 */
export function buildRuns(
  rows: readonly RuntimeMarkerRow[],
  currentBootId: string | null,
): RuntimeRun[] {
  const stops = new Map<string, Date>();
  for (const row of rows) {
    if (row.eventType !== RUNTIME_STOPPED) continue;
    const bootId = asRecord(row.metadata).bootId;
    if (typeof bootId !== 'string') continue;
    // Keep the earliest stop for a boot id: a second one would be a repeat,
    // and the first is when it actually went away.
    const existing = stops.get(bootId);
    if (existing == null || row.createdAt < existing) stops.set(bootId, row.createdAt);
  }

  const starts = rows
    .filter((r) => r.eventType === RUNTIME_STARTED)
    .map((r) => ({ row: r, meta: asRecord(r.metadata) }))
    .filter((r) => typeof r.meta.bootId === 'string')
    // Oldest first while pairing, so "the next run" is simply the next index.
    .sort((a, b) => a.row.createdAt.getTime() - b.row.createdAt.getTime());

  const runs: RuntimeRun[] = starts.map(({ row, meta }) => {
    const bootId = meta.bootId as string;
    const stoppedAt = stops.get(bootId) ?? null;
    const ending: RunEnding =
      bootId === currentBootId
        ? { kind: 'running' }
        : stoppedAt != null
          ? { kind: 'stopped-cleanly', at: stoppedAt }
          : { kind: 'no-stop-recorded', lastSeenAt: null };

    const loops = asRecord(meta.loops);
    return {
      bootId,
      startedAt: row.createdAt,
      ending,
      offForMsBefore: null,
      loops: Object.fromEntries(
        Object.entries(loops).filter((e): e is [string, boolean] => typeof e[1] === 'boolean'),
      ),
      version: typeof meta.version === 'string' ? meta.version : null,
      pid: typeof meta.pid === 'number' ? meta.pid : null,
    };
  });

  // A run's own boot-time lease read is the evidence for the PREVIOUS run's
  // last-seen instant, so it is filled in from the next run forward.
  for (let i = 0; i < runs.length; i += 1) {
    const previous = runs[i - 1];
    if (previous == null) continue;
    if (previous.ending.kind === 'no-stop-recorded') {
      const reported = asDate(starts[i]!.meta.previousRunLastSeenAt);
      // A last-seen instant BEFORE the run even started is evidence about
      // some other run — a stale heartbeat row, or a reading taken while a
      // different process held the lease. Discarding it keeps the ending
      // honestly unknown instead of claiming a run died before it began.
      previous.ending.lastSeenAt =
        reported != null && reported.getTime() >= previous.startedAt.getTime() ? reported : null;
    }
    const end = endOf(previous);
    if (end != null) {
      runs[i]!.offForMsBefore = Math.max(0, runs[i]!.startedAt.getTime() - end.getTime());
    }
  }

  return runs.reverse();
}

export type GapVerdict =
  /** Nothing was running for the whole window. Silence is expected. */
  | 'stack-was-off'
  /** A run covered the whole window and produced nothing. A real fault. */
  | 'running-and-silent'
  /** A run covered part of it. Silence is explained for the rest. */
  | 'partly-covered'
  /** No markers reach this window — every run before this feature shipped. */
  | 'unknown';

export interface GapRead {
  verdict: GapVerdict;
  /** Milliseconds of the window during which something was demonstrably up. */
  coveredMs: number;
  windowMs: number;
  detail: string;
}

/**
 * "There is no activity between these two instants — is something broken?"
 *
 * This is the requirement from Phase 4.2 in one function: monitoring must not
 * read the stack simply being off as an outage. A verdict of `stack-was-off`
 * means the silence is fully explained and nothing needs looking at.
 *
 * `now` bounds a still-running run, which has no recorded end.
 */
export function classifyGap(
  from: Date,
  to: Date,
  runs: readonly RuntimeRun[],
  now: Date,
): GapRead {
  const windowMs = Math.max(0, to.getTime() - from.getTime());
  if (runs.length === 0) {
    return {
      verdict: 'unknown',
      coveredMs: 0,
      windowMs,
      detail:
        'No runtime markers exist for this window, so nothing can be said about whether the stack ' +
        'was up. Every run before this feature shipped reads this way; it is not evidence of an outage.',
    };
  }

  // Merge the runs' live intervals and intersect them with the window. Runs
  // cannot overlap on one machine, but a second instance would, and summing
  // raw overlaps would then report more coverage than the window is long.
  const intervals: Array<[number, number]> = [];
  for (const run of runs) {
    const end = run.ending.kind === 'running' ? now : endOf(run);
    // A run with no measured end contributes nothing: its start alone proves
    // it was up at one instant, not across a window.
    if (end == null) continue;
    const lo = Math.max(from.getTime(), run.startedAt.getTime());
    const hi = Math.min(to.getTime(), end.getTime());
    if (hi > lo) intervals.push([lo, hi]);
  }
  intervals.sort((a, b) => a[0] - b[0]);

  let coveredMs = 0;
  let cursor = -Infinity;
  for (const [lo, hi] of intervals) {
    const start = Math.max(lo, cursor);
    if (hi > start) coveredMs += hi - start;
    cursor = Math.max(cursor, hi);
  }

  const earliest = runs[runs.length - 1]!.startedAt;
  if (coveredMs === 0) {
    // Nothing covered it — but "off" and "no records yet" are different
    // answers, and claiming the first when it is really the second is exactly
    // the mistake this function exists to prevent.
    if (earliest.getTime() > from.getTime()) {
      return {
        verdict: 'unknown',
        coveredMs: 0,
        windowMs,
        detail:
          `The oldest runtime marker is ${earliest.toISOString()}, after this window began, so there ` +
          'is no record of what was running during it.',
      };
    }
    return {
      verdict: 'stack-was-off',
      coveredMs: 0,
      windowMs,
      detail:
        'Nothing was running for any of this window, so no activity is the expected and correct ' +
        'result. There is nothing here to investigate.',
    };
  }

  // A hair under the full window still counts as covered: the start marker is
  // written after `listen()` resolves, so the first moments of a run are
  // genuinely a few hundred ms short of its wall-clock span.
  if (coveredMs >= windowMs - 1_000) {
    return {
      verdict: 'running-and-silent',
      coveredMs,
      windowMs,
      detail:
        'Something was up for the whole window and produced nothing. This silence is NOT explained ' +
        'by the stack being off, so it is a real fault — check the loop enable flags recorded on the ' +
        'run before looking further.',
    };
  }

  return {
    verdict: 'partly-covered',
    coveredMs,
    windowMs,
    detail:
      `Something was up for ${Math.round(coveredMs / 1_000)}s of this ${Math.round(windowMs / 1_000)}s ` +
      'window and off for the rest. Silence is expected while it was off; judge only the covered part.',
  };
}
