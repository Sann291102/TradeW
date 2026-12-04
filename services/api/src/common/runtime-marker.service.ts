import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { LeaderElectionService, RUNTIME_HEARTBEAT_JOB } from './leader-election';
import {
  buildRuns,
  classifyGap,
  RUNTIME_EVENT_TYPES,
  RUNTIME_STARTED,
  RUNTIME_STOPPED,
  type GapRead,
  type RuntimeRun,
} from './runtime-marker';

/** How many runs the console lists. Two rows per run, so this is cheap. */
const DEFAULT_RUN_LIMIT = 20;

/**
 * A stop write happens while the process is on its way out. Prisma's own
 * `onModuleDestroy` disconnects in the SAME shutdown phase as this one and
 * Nest does not order providers within a phase, so the client may already be
 * closed; Prisma reconnects lazily on the next query, which is why this works
 * either way. What must not happen is shutdown hanging on it.
 */
const STOP_WRITE_TIMEOUT_MS = 2_000;

/**
 * Which background loops were armed, as booleans.
 *
 * This is the most useful half of the start marker and the part nothing else
 * records. A loop can be silent for three reasons — the machine was off, the
 * process died, or **the loop was switched off by configuration** — and the
 * third reads identically to a fault while being by far the easiest to fix.
 * Recording the resolved flags at every start means a gap can be explained
 * without anyone guessing what the environment held at the time.
 *
 * Values are resolved to `true`/`false` here, never stored verbatim: an env
 * value can carry a secret, and a boolean cannot.
 */
function loopFlags(env: NodeJS.ProcessEnv): Record<string, boolean> {
  const on = (name: string, fallback: boolean): boolean => {
    const raw = env[name];
    if (raw == null || raw === '') return fallback;
    return raw.toLowerCase() === 'true';
  };
  return {
    paperExecution: on('PAPER_EXECUTION_ENABLED', false),
    autonomousObserver: on('AUTONOMOUS_OBSERVER_ENABLED', false),
    autonomousEngine: on('AUTONOMOUS_ENGINE_ENABLED', false),
    feedHealthWatch: on('FEED_HEALTH_WATCH_ENABLED', true),
    squareOffSweep: on('SQUARE_OFF_SWEEP_ENABLED', true),
    eodEmail: on('EOD_EMAIL_ENABLED', false),
    // Unset -> 0 -> the auto-scan timer never starts, which is the Phase 6.1
    // finding. Recorded as "is it armed", not as the interval.
    learningAutoscan: Number(env.SENTINEL_LEARNING_AUTOSCAN_INTERVAL_MS ?? 0) > 0,
  };
}

/**
 * Writes two rows per run so a gap in trading activity can be explained.
 *
 * See `runtime-marker.ts` for why this exists, why `lastSeen` carries more
 * weight than the stop row on this machine, and what it cannot see.
 *
 * ## Deliberately NOT leader-gated
 *
 * Every other loop in this codebase asks `isLeader()` first. This one must
 * not: a process's own lifecycle is a fact about that process, and a second
 * replica's boot is a second real event. Gating it would mean the follower's
 * run left no trace at all — the exact blindness this closes. Two replicas
 * produce two runs, told apart by boot id.
 *
 * ## No new table
 *
 * `AuditEvent` already has a nullable `userId`, a free-form `eventType`, a
 * `Json` metadata column and an index on `[eventType, createdAt]`. A feed
 * outage or a boot belongs to nobody in particular, so the nullable user is
 * the right shape rather than a compromise, and this ships with **no
 * migration** — which matters, because two migrations in this repository have
 * never been applied.
 */
@Injectable()
export class RuntimeMarkerService implements OnModuleDestroy {
  private readonly logger = new Logger(RuntimeMarkerService.name);

  /**
   * This run's identity. Random per process, never the hostname — the same
   * reasoning as `LeaderElectionService.holderId`: a platform that reuses
   * hostnames would otherwise merge two live runs into one.
   */
  readonly bootId = randomUUID();

  private startedAt: Date | null = null;
  private stopWritten = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
  ) {}

  /**
   * Called from `main.ts` AFTER `listen()` resolves, not from a lifecycle hook.
   *
   * Building the container is not starting the stack. `scripts/verify-di-graph.ts`
   * and the other `verify:*` scripts construct the whole application to check
   * their own thing; from `onModuleInit` each of those would stamp a start
   * marker and leave a run in the history that never served a request. Reaching
   * `listen()` is the event worth recording.
   */
  async recordStart(now: Date = new Date()): Promise<void> {
    this.startedAt = now;
    const previousRunLastSeenAt = this.leader.previousRunLastSeenAt();
    // Registered HERE, not in `LeaderElectionService.onModuleInit`, and for the
    // same reason this method is called from `main.ts`: building the container
    // is not starting the stack. Registered from a lifecycle hook, every
    // `verify:*` script run against the real database would renew the
    // heartbeat while the API was down, and the next real boot would then read
    // "last alive seconds ago" for a service that had been off for days —
    // collapsing exactly the off-interval this feature exists to measure.
    this.leader.register(RUNTIME_HEARTBEAT_JOB);
    const flags = loopFlags(process.env);
    const armed = Object.entries(flags).filter(([, v]) => v).map(([k]) => k);
    this.logger.log(
      `runtime marker: boot ${this.bootId} — loops armed: ${armed.length === 0 ? 'none' : armed.join(', ')}` +
        `${previousRunLastSeenAt == null ? '' : `; previous run last alive ${previousRunLastSeenAt.toISOString()}`}`,
    );
    await this.write(RUNTIME_STARTED, {
      bootId: this.bootId,
      pid: process.pid,
      version: process.env.npm_package_version ?? null,
      nodeVersion: process.versions.node,
      loops: flags,
      previousRunLastSeenAt: previousRunLastSeenAt?.toISOString() ?? null,
    });
  }

  /**
   * Best effort, and usually never reached on the owner's machine — the
   * launcher force-kills with `taskkill /F`, which delivers no signal. It is
   * written anyway because it costs one row, it is what a supervisor or a real
   * SIGTERM would produce once Phase 4.1 lands, and when it IS written it is
   * the one unambiguous ending.
   */
  async onModuleDestroy(): Promise<void> {
    if (this.stopWritten) return;
    this.stopWritten = true;
    const write = this.write(RUNTIME_STOPPED, {
      bootId: this.bootId,
      pid: process.pid,
      // Paired to its start BY BOOT ID, never by time order, so interleaved
      // runs cannot be stitched to the wrong start.
      startedAt: this.startedAt?.toISOString() ?? null,
    });
    // Shutdown must not hang on an audit row.
    await Promise.race([
      write,
      new Promise<void>((resolve) => setTimeout(resolve, STOP_WRITE_TIMEOUT_MS).unref?.()),
    ]);
  }

  /** The runs on record, newest first. */
  async runs(limit = DEFAULT_RUN_LIMIT): Promise<RuntimeRun[]> {
    const rows = await this.prisma.auditEvent.findMany({
      where: { eventType: { in: [...RUNTIME_EVENT_TYPES] } },
      orderBy: { createdAt: 'desc' },
      // Two rows per run at most, and a stop can lag its start past the
      // boundary, so read generously and let `buildRuns` pair them.
      take: Math.max(2, limit) * 3,
      select: { eventType: true, createdAt: true, metadata: true },
    });
    return buildRuns(rows, this.bootId).slice(0, limit);
  }

  /**
   * "Nothing happened between these two instants — is that a fault?"
   *
   * The Phase 4.2 requirement in one call: silence while nothing was running
   * is the correct result, not an outage.
   */
  async explainGap(from: Date, to: Date, now: Date = new Date()): Promise<GapRead> {
    return classifyGap(from, to, await this.runs(100), now);
  }

  /** What the console reads: this run, the previous runs, and nothing derived. */
  async status(now: Date = new Date()): Promise<{
    bootId: string;
    startedAt: string | null;
    previousRunLastSeenAt: string | null;
    runs: Array<Omit<RuntimeRun, 'startedAt' | 'ending'> & {
      startedAt: string;
      ending: { kind: string; at?: string; lastSeenAt?: string | null };
    }>;
    now: string;
  }> {
    const runs = await this.runs();
    return {
      bootId: this.bootId,
      startedAt: this.startedAt?.toISOString() ?? null,
      previousRunLastSeenAt: this.leader.previousRunLastSeenAt()?.toISOString() ?? null,
      runs: runs.map((run) => ({
        ...run,
        startedAt: run.startedAt.toISOString(),
        ending:
          run.ending.kind === 'stopped-cleanly'
            ? { kind: run.ending.kind, at: run.ending.at.toISOString() }
            : run.ending.kind === 'no-stop-recorded'
              ? { kind: run.ending.kind, lastSeenAt: run.ending.lastSeenAt?.toISOString() ?? null }
              : { kind: run.ending.kind },
      })),
      now: now.toISOString(),
    };
  }

  /**
   * One row, and it must never be the reason a boot or a shutdown fails.
   *
   * `userId`, `ip` and `userAgent` stay null: this is a fact about a process,
   * not about a person, and the audit page renders what it is given.
   */
  private async write(eventType: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { eventType, metadata: metadata as never } });
    } catch (err) {
      this.logger.warn(
        `could not write the ${eventType} marker — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
