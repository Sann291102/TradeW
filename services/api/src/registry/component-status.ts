import type { ComponentSpec } from '@tradew/ai-core';

/**
 * How a registered component's runtime status is decided — from measurements
 * only. Pure, so the rules are pinned by `component-status.spec.ts`.
 *
 * The vocabulary is deliberately wider than "up / down", because the honest
 * answer often is neither:
 *
 *  · `running`       — it reported completed work within its expected interval
 *  · `active`        — an on-demand component that did work in the last 15 min
 *  · `idle`          — an on-demand component that has worked before, not recently
 *  · `degraded`      — it is working, but on a fallback, partially, or with recent errors
 *  · `failing`       — its most recent unit of work failed
 *  · `stale`         — a timed component whose last work is older than 3× its interval
 *  · `disabled`      — its switch is off (read from config or reported by the component)
 *  · `lease-only`    — its process holds its job lease, but the work itself is not
 *                      instrumented, so whether the work succeeds is UNKNOWN
 *  · `not-reporting` — no measurement of any kind. Never drawn as idle or healthy.
 */
export type ComponentStatus =
  | 'running'
  | 'active'
  | 'idle'
  | 'degraded'
  | 'failing'
  | 'stale'
  | 'disabled'
  | 'lease-only'
  | 'not-reporting';

export interface HeartbeatEvidence {
  instanceId: string;
  process: string;
  status: string;
  kind: string;
  detail: string | null;
  beatCount: number;
  errorCount: number;
  lastError: string | null;
  lastErrorAt: Date | null;
  lastBeatAt: Date;
}

export interface ActivityEvidence {
  count24h: number;
  errors24h: number;
  lastAt: Date | null;
  lastState: string | null;
  lastDetail: string | null;
}

export interface RunEvidence {
  count24h: number;
  errors24h: number;
  /** Runs still `running` 10+ minutes after they started — derived, never written back. */
  abandoned24h: number;
  lastStartedAt: Date | null;
  lastStatus: string | null;
  lastError: string | null;
}

export interface LeaseEvidence {
  holder: string;
  renewedAt: Date;
  expiresAt: Date;
}

export interface PerceptorEvidence {
  enabled: boolean;
  status: string;
  lastSensedAt: Date | null;
  totalPercepts: number;
  consecutiveFailures: number;
  lastError: string | null;
}

export interface ComponentEvidence {
  heartbeats: HeartbeatEvidence[];
  activity: ActivityEvidence | null;
  runs: RunEvidence | null;
  lease: LeaseEvidence | null;
  perceptor: PerceptorEvidence | null;
}

export interface DerivedStatus {
  status: ComponentStatus;
  /** One sentence saying which measurement decided it. */
  reason: string;
  /** When it last demonstrably did work, or null. */
  lastWorkAt: Date | null;
}

export const STALE_MULTIPLIER = 3;
/** A floor so a 2 s loop is not called stale over one slow database write. */
export const STALE_FLOOR_MS = 90_000;
export const ACTIVE_WINDOW_MS = 15 * 60_000;

function ago(ms: number): string {
  if (ms < 90_000) return `${Math.round(ms / 1000)} s ago`;
  if (ms < 90 * 60_000) return `${Math.round(ms / 60_000)} min ago`;
  if (ms < 48 * 3_600_000) return `${Math.round(ms / 3_600_000)} h ago`;
  return `${Math.round(ms / 86_400_000)} d ago`;
}

function latest(dates: Array<Date | null | undefined>): Date | null {
  let best: Date | null = null;
  for (const d of dates) if (d && (!best || d.getTime() > best.getTime())) best = d;
  return best;
}

export function deriveStatus(spec: ComponentSpec, ev: ComponentEvidence, gateOn: boolean, now: Date): DerivedStatus {
  // Only a completed unit of work counts; a boot or a probe proves the process, not the work.
  const workBeats = ev.heartbeats.filter((h) => h.kind === 'cycle');
  const newestBeat = [...workBeats].sort((a, b) => b.lastBeatAt.getTime() - a.lastBeatAt.getTime())[0];
  const lastWorkAt = latest([
    newestBeat?.lastBeatAt,
    ev.activity?.lastAt,
    ev.runs?.lastStartedAt,
    ev.perceptor?.lastSensedAt,
  ]);

  // The component itself said it is switched off — that outranks our config read,
  // because it is the component's own process that decides.
  if (newestBeat?.status === 'disabled') {
    return { status: 'disabled', reason: `Reported disabled ${ago(now.getTime() - newestBeat.lastBeatAt.getTime())}: ${newestBeat.detail ?? 'switched off'}`, lastWorkAt };
  }
  if (!gateOn) {
    return {
      status: 'disabled',
      reason: spec.gate ? `${spec.gate.env} is off` : 'switched off',
      lastWorkAt,
    };
  }
  if (ev.perceptor && !ev.perceptor.enabled) {
    return { status: 'disabled', reason: 'Perceptor disabled by an operator', lastWorkAt };
  }

  if (!lastWorkAt) {
    if (ev.lease && ev.lease.expiresAt.getTime() > now.getTime()) {
      return {
        status: 'lease-only',
        reason: `Its process holds lease ${spec.telemetry.leaseJob} (renewed ${ago(now.getTime() - ev.lease.renewedAt.getTime())}), but this work is not instrumented, so whether it succeeds is unknown.`,
        lastWorkAt: null,
      };
    }
    return { status: 'not-reporting', reason: notReportingReason(spec), lastWorkAt: null };
  }

  const age = now.getTime() - lastWorkAt.getTime();
  const lastFailed =
    newestBeat?.status === 'error' && newestBeat.lastBeatAt.getTime() >= lastWorkAt.getTime() - 1_000
      ? newestBeat.lastError ?? newestBeat.detail ?? 'last unit of work failed'
      : ev.activity?.lastState === 'error' && ev.activity.lastAt && ev.activity.lastAt.getTime() >= lastWorkAt.getTime() - 1_000
        ? ev.activity.lastDetail ?? 'last transition was an error'
        : ev.runs?.lastStatus === 'error' && ev.runs.lastStartedAt && ev.runs.lastStartedAt.getTime() >= lastWorkAt.getTime() - 1_000
          ? ev.runs.lastError ?? 'last run failed'
          : ev.perceptor && ev.perceptor.consecutiveFailures > 0
            ? ev.perceptor.lastError ?? 'perceptor failing'
            : null;

  if (spec.cadenceMs !== null) {
    const limit = Math.max(spec.cadenceMs * STALE_MULTIPLIER, STALE_FLOOR_MS);
    if (age > limit) {
      return { status: 'stale', reason: `Last work ${ago(age)}; expected every ${Math.round(spec.cadenceMs / 1000)} s.`, lastWorkAt };
    }
  }
  if (lastFailed) return { status: 'failing', reason: `Most recent work failed: ${lastFailed}`.slice(0, 300), lastWorkAt };

  const recentErrors = (ev.activity?.errors24h ?? 0) + (ev.runs?.errors24h ?? 0);
  const degradedBeat = newestBeat?.status === 'degraded' && newestBeat.lastBeatAt.getTime() >= lastWorkAt.getTime() - 1_000;
  if (degradedBeat) return { status: 'degraded', reason: `Working on a fallback: ${newestBeat?.detail ?? 'degraded'}`.slice(0, 300), lastWorkAt };

  if (spec.cadenceMs !== null) {
    if (recentErrors > 0) return { status: 'degraded', reason: `Working; ${recentErrors} error(s) in the last 24 h.`, lastWorkAt };
    return { status: 'running', reason: `Last work ${ago(age)}.`, lastWorkAt };
  }

  // On demand: quiet is not a fault.
  if (age <= ACTIVE_WINDOW_MS) {
    if (recentErrors > 0) return { status: 'degraded', reason: `Active ${ago(age)}; ${recentErrors} error(s) in the last 24 h.`, lastWorkAt };
    return { status: 'active', reason: `Last request ${ago(age)}.`, lastWorkAt };
  }
  return { status: 'idle', reason: `Runs on request; last request ${ago(age)}.`, lastWorkAt };
}

function notReportingReason(spec: ComponentSpec): string {
  const t = spec.telemetry;
  if (!t.system && !t.heartbeat && !t.leaseJob && !t.perceptorId) {
    return 'This component emits no telemetry, so its runtime state cannot be measured.';
  }
  if (spec.process !== 'api') {
    return `No telemetry has arrived from ${spec.process}. Either the process is not running, or it is not forwarding (TELEMETRY_INGEST_URL unset).`;
  }
  return 'Instrumented, but no measurement has been recorded yet.';
}
