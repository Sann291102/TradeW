'use client';

import { useState } from 'react';
import { admin } from '@/lib/api';
import {
  Empty, MetricCard, Panel, Pill, SectionTitle, StatusIndicator, Table, Td, Th,
  WindowPicker, ago, fmtNum, fmtTime, usePolling,
} from '@/components/ui';

/**
 * A measured off-interval, in words.
 *
 * Null is rendered as "unknown" and never as "0" — an unmeasured gap turning
 * into a measured zero is how a three-day outage would read as continuous
 * service.
 */
function offFor(ms: number | null): string {
  if (ms == null) return 'unknown';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)} h`;
  return `${(ms / 86_400_000).toFixed(1)} days`;
}

/**
 * Execution — and, mainly, why nothing is trading.
 *
 * ## Why this page exists
 *
 * For a fortnight the honest answer to "why has the brain not traded?" was
 * that nobody could tell. The information existed: a timestamp age in a log
 * string computed every 60 s and thrown away, a refusal code logged and never
 * stored, and an evaluation table that showed only `agent-allowed` noise
 * because the executor doing the refusing never wrote to it. Diagnosing one
 * outage took a log window that has since been overwritten.
 *
 * So the page is built around the refusal, not the order flow.
 *
 * ## There are TWO executors and this page shows both separately
 *
 * They are not two views of one thing, and merging them would hide the very
 * problem that made this hard to find:
 *
 *   · **Path A** — `ExecutionSchedulerService`, agent `sentinel-alpha`. Writes
 *     `ExecutionIntent` and `ExecutionEvaluationLog`, which is what
 *     `/execution/rejections` reads.
 *   · **Path B** — the autonomous brain, agent `autonomous-brain`. Places its
 *     orders down its own path and writes neither of those tables. Its
 *     refusals live on `AutonomousCandidate`.
 *
 * Path A's rejection buckets can be busy while Path B is the one refusing
 * every trade. That is exactly what happened.
 *
 * ## Nothing here is illustrative
 *
 * No sample row, no placeholder figure. Where a number is not available the
 * page says which endpoint does not exist yet rather than drawing a plausible
 * one — a console that invents activity is worse than one that shows none,
 * because an operator cannot tell which they are looking at.
 */

/** Tone by what a gate outcome MEANS — green only for "it traded". */
function refusalTone(refusal: string | null): 'good' | 'warn' | 'bad' | 'info' | 'neutral' {
  if (refusal == null) return 'good';
  switch (refusal) {
    // Configuration, not a fault: someone turned it off or never set it up.
    case 'execution-disabled':
    case 'no-profile':
    case 'market-closed':
      return 'neutral';
    // The gate did its job on data that was wrong or absent.
    case 'stale-data':
    case 'instrument-unresolvable':
      return 'bad';
    // The gate did its job on sound data. Not a defect.
    case 'contract-unavailable':
    case 'sizing-refused':
    case 'risk-gate-refused':
    case 'entry-missed':
      return 'warn';
    case 'order-failed':
      return 'bad';
    default:
      return 'info';
  }
}

export default function ExecutionPage() {
  const [hours, setHours] = useState(24);

  const status = usePolling(() => admin.execution.status(), [], 10_000);
  const brain = usePolling(() => admin.execution.brainRefusals(hours), [hours], 15_000);
  const pathA = usePolling(() => admin.execution.rejections(hours), [hours], 30_000);
  const profiles = usePolling(() => admin.execution.profiles(), [], 30_000);
  const positions = usePolling(() => admin.execution.positions(), [], 10_000);
  const feed = usePolling(() => admin.execution.feedHealth(), [], 15_000);
  const runtime = usePolling(() => admin.execution.runtime(), [], 60_000);

  const s = status.data;
  const b = brain.data;
  const f = feed.data;
  const rt = runtime.data;

  return (
    <div className="space-y-6">
      {/* ---------------------------------------------------------- header */}
      <div>
        <h1 className="text-lg font-semibold">Execution &amp; Why Not Trading</h1>
        <p className="mt-1 max-w-3xl text-sm text-faint">
          Two independent executors run against the same profiles with different gate sets. Both are
          shown separately below, because a busy rejection list on one says nothing about the other.
        </p>
      </div>

      {/* --------------------------------------------------- runtime history */}
      {/*
        First, above even the feed. A gap in activity has three possible
        explanations and they must be ruled out in this order: nothing was
        running, the feed was dead, or a gate refused. Reading the second or
        third before the first is how days the machine was simply switched off
        got investigated as outages.
      */}
      <SectionTitle right={<span className="text-[11px] text-faint">{runtime.error ?? ago(rt?.startedAt ?? null)}</span>}>
        This run, and the ones before it
      </SectionTitle>

      {runtime.error ? (
        <Panel><Empty>Could not read the runtime history: {runtime.error}</Empty></Panel>
      ) : rt == null ? (
        <Panel><Empty>Reading the runtime history…</Empty></Panel>
      ) : rt.runs.length === 0 ? (
        <Panel>
          <Empty>
            No runs on record yet. This run&apos;s marker is written just after the API starts
            listening, so it appears within a few seconds of a restart. Runs from before this
            feature shipped left no marker and will never appear.
          </Empty>
        </Panel>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard
              label="This run started"
              value={rt.startedAt ? ago(rt.startedAt) : 'not recorded'}
              tone={rt.startedAt ? 'good' : 'warn'}
              sub={rt.startedAt ? fmtTime(rt.startedAt) : 'the marker write failed — see the API log'}
              live={rt.startedAt != null}
            />
            <MetricCard
              label="Previous run last alive"
              value={rt.previousRunLastSeenAt ? fmtTime(rt.previousRunLastSeenAt) : 'unknown'}
              tone="neutral"
              sub={
                rt.previousRunLastSeenAt
                  ? 'measured from the job heartbeat, not guessed'
                  : 'no heartbeat survived — normal after a clean shutdown'
              }
            />
            <MetricCard
              label="Runs on record"
              value={String(rt.runs.length)}
              tone="neutral"
              sub="newest first, most recent 20"
            />
            <MetricCard
              label="Off before this run"
              value={offFor(rt.runs[0]?.offForMsBefore ?? null)}
              tone={rt.runs[0]?.offForMsBefore == null ? 'warn' : 'neutral'}
              sub={
                rt.runs[0]?.offForMsBefore == null
                  ? 'the previous run’s end was never measured'
                  : 'no activity during this is expected'
              }
            />
          </div>

          <Panel
            title="Every run, and how it ended"
            subtitle="A gap between two runs explains itself: nothing was running, so no scan, no trade and no evaluation is the correct result and not an outage. NOTE: `no stop recorded` is NOT a crash — the launcher stops the API with `taskkill /F`, which delivers no signal, so this is what an ordinary restart looks like here; the last-alive instant comes from the job heartbeat the NEXT run read at its own boot. NOTE: no run shows an uptime, deliberately. A sleep or hibernate in the middle of a run is invisible to this design, so the difference between two wall-clock stamps is not time spent running — only the instants below were actually observed."
          >
            <Table head={<tr><Th>Started</Th><Th>How it ended</Th><Th>Off before it</Th><Th>Loops armed</Th></tr>}>
              {rt.runs.map((run) => {
                const armed = Object.entries(run.loops).filter(([, on]) => on).map(([name]) => name);
                return (
                  <tr key={run.bootId}>
                    <Td>
                      <div>{fmtTime(run.startedAt)}</div>
                      <div className="text-[11px] text-faint">{ago(run.startedAt)}{run.version ? ` · v${run.version}` : ''}</div>
                    </Td>
                    <Td>
                      {run.ending.kind === 'running' ? (
                        <Pill tone="good">running now</Pill>
                      ) : run.ending.kind === 'stopped-cleanly' ? (
                        <>
                          <Pill tone="neutral">stopped cleanly</Pill>
                          <div className="text-[11px] text-faint">{run.ending.at ? fmtTime(run.ending.at) : 'the instant was not recorded'}</div>
                        </>
                      ) : (
                        <>
                          <Pill tone="warn">no stop recorded</Pill>
                          <div className="text-[11px] text-faint">
                            {run.ending.lastSeenAt
                              ? `last alive ${fmtTime(run.ending.lastSeenAt)}`
                              : 'last-alive instant unknown'}
                          </div>
                        </>
                      )}
                    </Td>
                    <Td>{offFor(run.offForMsBefore)}</Td>
                    <Td>
                      <div className="text-[11px] leading-relaxed">
                        {armed.length === 0 ? 'none — this run could not trade' : armed.join(', ')}
                      </div>
                    </Td>
                  </tr>
                );
              })}
            </Table>
          </Panel>
        </>
      )}

      {/* ----------------------------------------------------- feed health */}
      {/*
        Above the loops, deliberately. A dead feed refuses every setup at the
        freshness gate, so a loop that is ticking perfectly and trading nothing
        is explained here and nowhere below.
      */}
      <SectionTitle right={<span className="text-[11px] text-faint">{feed.error ?? ago(f?.read?.at ?? null)}</span>}>
        The market feed
      </SectionTitle>

      {feed.error ? (
        <Panel><Empty>Could not read the feed health: {feed.error}</Empty></Panel>
      ) : f == null ? (
        <Panel><Empty>Reading the feed health…</Empty></Panel>
      ) : f.read == null ? (
        <Panel>
          <Empty>
            The feed-health watcher has not completed a poll yet. It reads every{' '}
            {Math.round(f.watchMs / 1000)}s; if this persists, this process is not the leader for that
            job, or the watcher is disabled.
          </Empty>
        </Panel>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard
              label="Feed"
              value={f.read.health}
              tone={f.read.health === 'ticking' ? 'good' : f.sessionOpen ? 'bad' : 'warn'}
              sub={
                f.read.health === 'ticking'
                  ? 'alive — not the same as fresh enough to trade'
                  : f.sessionOpen
                    ? 'the session is OPEN — this is a fault'
                    : 'the session is shut, so this is expected'
              }
              live={f.read.health === 'ticking'}
            />
            <MetricCard
              label="Newest index tick"
              value={f.read.ageMs == null ? 'unknown' : `${(f.read.ageMs / 1000).toFixed(1)}s`}
              tone={f.read.ageMs == null ? 'warn' : f.read.ageMs <= f.staleAlertMs ? 'neutral' : 'bad'}
              sub={`alert threshold ${Math.round(f.staleAlertMs / 1000)}s`}
            />
            <MetricCard
              label="Bridge socket"
              value={f.read.feedStatus ?? 'no answer'}
              tone={f.read.feedStatus === 'connected' ? 'good' : 'bad'}
              sub={f.read.feedStatus == null ? 'the bridge itself did not answer' : 'as the bridge reports it'}
            />
            <MetricCard
              label="Broker token"
              value={f.read.credentialSuspect ? 'not usable' : f.read.feedStatus == null ? 'unknown' : 'held'}
              tone={f.read.credentialSuspect ? 'bad' : f.read.feedStatus == null ? 'warn' : 'good'}
              sub={f.read.credentialSuspect ? 'very likely the cause' : 'the bridge holds a token it believes good'}
            />
          </div>
          <Panel
            title={f.alerting ? `Reporting ${f.alerting} since ${ago(f.alertingSince)}` : 'No fault being reported'}
            subtitle="The three faults below used to look identical. `unreachable` is the bridge process; `disconnected` is the bridge saying its own Dhan socket is down; `silent` is a connected socket with nothing coming down it. They need three different fixes. NOTE: this state is measured against the ALERT threshold above, which is deliberately looser than the trade gate — each profile refuses on its own `maxQuoteAgeMs` (15s by default), so a feed reading `ticking` here can still be refusing every setup at the freshness gate. Path B's refusal list below is where that shows."
          >
            <div className="px-4 py-3 text-[12px] leading-relaxed text-faint">{f.read.detail}</div>
          </Panel>
        </>
      )}

      {/* ----------------------------------------------------- loop status */}
      <SectionTitle right={<span className="text-[11px] text-faint">{status.error ?? ago(s?.startedAt ?? null)}</span>}>
        The loops
      </SectionTitle>

      {status.error ? (
        <Panel><Empty>Could not read the loop status: {status.error}</Empty></Panel>
      ) : s == null ? (
        <Panel><Empty>Reading the loop status…</Empty></Panel>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard
              label="Execution loop"
              value={s.enabled ? 'enabled' : 'disabled'}
              tone={s.enabled ? 'good' : 'bad'}
              sub={s.intervalMs == null ? 'no interval set' : `every ${Math.round(s.intervalMs / 1000)}s`}
              live={s.enabled}
            />
            <MetricCard
              label="Last evaluate"
              value={s.lastEvaluateAt ? ago(s.lastEvaluateAt) : 'never'}
              tone={s.lastEvaluateAt ? 'neutral' : 'warn'}
              sub={s.evaluating ? 'running now' : s.isEvaluateLeader ? 'this process is leader' : 'another process leads'}
            />
            <MetricCard
              label="Last manage"
              value={s.lastManageAt ? ago(s.lastManageAt) : 'never'}
              tone={s.lastManageAt ? 'neutral' : 'warn'}
              sub={
                s.lastManage
                  ? `${s.lastManage.evaluated} evaluated · ${s.lastManage.exited} exited · ${s.lastManage.errors} errors`
                  : 'no pass recorded'
              }
            />
            <MetricCard
              label="Last reconcile"
              value={s.lastReconcileAt ? ago(s.lastReconcileAt) : 'never'}
              tone={s.lastReconcileAt ? 'neutral' : 'warn'}
              sub={s.isReconcileLeader ? 'this process is leader' : 'another process leads'}
            />
          </div>
          <Panel
            title="Leadership"
            subtitle="Which timers this process owns. A loop with no leader anywhere is a stopped loop, not a quiet one."
          >
            <div className="flex flex-wrap gap-4 px-4 py-3">
              <StatusIndicator label="evaluate" tone={s.isEvaluateLeader ? 'good' : 'neutral'} pulse={s.evaluating} />
              <StatusIndicator label="manage" tone={s.isManageLeader ? 'good' : 'neutral'} pulse={s.managing} />
              <StatusIndicator label="reconcile" tone={s.isReconcileLeader ? 'good' : 'neutral'} pulse={s.reconciling} />
            </div>
            <p className="border-t border-white/[0.06] px-4 py-2 text-[11px] text-faint">
              Per-job <code>JobLease</code> rows with their <code>renewedAt</code> are not shown: no endpoint
              exposes them yet. The flags above come from <code>/execution/status</code> and report only
              what <em>this</em> process holds.
            </p>
          </Panel>
        </>
      )}

      {/* -------------------------------------------- why not trading (B) */}
      <SectionTitle right={<WindowPicker hours={hours} onChange={setHours} />}>
        Why the brain is not trading — Path B
      </SectionTitle>

      {brain.error ? (
        <Panel>
          <Empty>
            Could not read the brain&apos;s refusals: {brain.error}. If this says a column does not exist, the
            migration has not been applied — run <code>npm run migrate:deploy -w @tradew/database</code>.
          </Empty>
        </Panel>
      ) : b == null ? (
        <Panel><Empty>Reading the brain&apos;s refusals…</Empty></Panel>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard label="Candidates accepted" value={fmtNum(b.accepted)} sub={`in the last ${b.hours}h`} />
            <MetricCard
              label="Reached a gate"
              value={fmtNum(b.checked)}
              tone={b.accepted > 0 && b.checked === 0 ? 'warn' : 'neutral'}
              sub={b.accepted === b.checked ? 'all of them' : `${b.accepted - b.checked} never attempted`}
            />
            <MetricCard label="Became orders" value={fmtNum(b.executed)} tone={b.executed > 0 ? 'good' : 'warn'} accent="green" />
            <MetricCard label="Refused" value={fmtNum(b.refused)} tone={b.refused > 0 ? 'warn' : 'neutral'} accent="amber" />
          </div>

          {b.buckets.length === 0 ? (
            <Panel>
              <Empty>
                No accepted candidate reached a gate in this window. Either the brain accepted nothing, or
                <code> AUTONOMOUS_ENGINE_ENABLED</code> is not <code>true</code> — in which case execution is
                never attempted and there is nothing to refuse.
              </Empty>
            </Panel>
          ) : (
            <Panel title="Grouped by what refused it" subtitle="The newest detail per group, with its own numbers in it.">
              <Table head={<><Th>Outcome</Th><Th>Count</Th><Th>Symbols</Th><Th>Last</Th><Th>What it said</Th></>}>
                {b.buckets.map((bucket) => (
                  <tr key={bucket.label} className="border-t border-white/[0.04]">
                    <Td><Pill tone={refusalTone(bucket.refusal)}>{bucket.refusal ?? 'executed'}</Pill></Td>
                    <Td className="tabular-nums">{fmtNum(bucket.count)}</Td>
                    <Td>{bucket.symbols.join(', ')}</Td>
                    <Td title={bucket.lastAt ?? undefined}>{bucket.lastAt ? ago(bucket.lastAt) : '—'}</Td>
                    <Td className="max-w-xl whitespace-pre-wrap text-[11px] text-faint">{bucket.lastDetail ?? '—'}</Td>
                  </tr>
                ))}
              </Table>
            </Panel>
          )}

          {b.lastTrace && (
            <Panel
              title={`Newest full gate trace — ${b.lastTrace.symbol}`}
              subtitle={`${b.lastTrace.setupName} · ${fmtTime(b.lastTrace.at)} · ${b.lastTrace.refusal ?? 'executed'}`}
            >
              {b.lastTrace.checks.length === 0 ? (
                <Empty>This decision recorded no gate trace.</Empty>
              ) : (
                <ol className="divide-y divide-white/[0.04]">
                  {b.lastTrace.checks.map((c, i) => (
                    <li key={`${c.id}-${i}`} className="flex gap-3 px-4 py-2">
                      <span className="w-6 shrink-0 text-[11px] tabular-nums text-faint">{i + 1}</span>
                      <span className="w-48 shrink-0">
                        <Pill tone={c.passed ? 'good' : 'bad'}>{c.id}</Pill>
                      </span>
                      <span className="whitespace-pre-wrap text-[11px] text-faint">{c.detail}</span>
                    </li>
                  ))}
                </ol>
              )}
              <p className="border-t border-white/[0.06] px-4 py-2 text-[11px] text-faint">
                The gate that refused is the last failing row. The refusal <em>code</em> alone is not enough:
                <code> contract-unavailable</code> was read as a chain-read failure for a fortnight when every
                instance was in fact <code>premium-rr-below-floor</code> — a different problem with a
                different fix.
              </p>
            </Panel>
          )}
        </>
      )}

      {/* -------------------------------------------- why not trading (A) */}
      <SectionTitle>Why the scheduler is not trading — Path A</SectionTitle>
      {pathA.error ? (
        <Panel><Empty>Could not read Path A&apos;s rejections: {pathA.error}</Empty></Panel>
      ) : pathA.data == null ? (
        <Panel><Empty>Reading Path A&apos;s rejections…</Empty></Panel>
      ) : pathA.data.buckets.length === 0 ? (
        <Panel><Empty>Path A refused nothing in the last {pathA.data.hours}h.</Empty></Panel>
      ) : (
        <Panel
          title={`${fmtNum(pathA.data.total)} refusals in ${pathA.data.hours}h`}
          subtitle="Grouped by the check that stopped it. This is the scheduler only — it says nothing about the brain. `agent-allowed` rows older than the ownership fix are the sweep evaluating profiles it does not own; it now skips them, so that bucket should stop growing."
        >
          <Table head={<><Th>Check</Th><Th>Count</Th><Th>Profile</Th><Th>Last</Th><Th>Reason</Th></>}>
            {pathA.data.buckets.map((bucket) => (
              <tr key={`${bucket.checkId}-${bucket.label}`} className="border-t border-white/[0.04]">
                <Td><Pill tone="info">{bucket.checkId ?? bucket.label}</Pill></Td>
                <Td className="tabular-nums">{fmtNum(bucket.count)}</Td>
                <Td>{bucket.lastProfileName ?? '—'}</Td>
                <Td title={bucket.lastAt ?? undefined}>{bucket.lastAt ? ago(bucket.lastAt) : '—'}</Td>
                <Td className="max-w-xl whitespace-pre-wrap text-[11px] text-faint">{bucket.lastReason ?? '—'}</Td>
              </tr>
            ))}
          </Table>
        </Panel>
      )}

      {/* ------------------------------------------------- live profiles */}
      <SectionTitle>Profiles</SectionTitle>
      {profiles.error ? (
        <Panel><Empty>Could not read the profiles: {profiles.error}</Empty></Panel>
      ) : profiles.data == null ? (
        <Panel><Empty>Reading the profiles…</Empty></Panel>
      ) : profiles.data.length === 0 ? (
        <Panel><Empty>No execution profile exists.</Empty></Panel>
      ) : (
        <Panel title={`${profiles.data.length} profile(s)`} subtitle="The `agent` column is which executor owns it. An `autonomous-brain` profile is skipped by the scheduler sweep, not refused by it — Path B runs those, so an empty Path A record for one is correct rather than a dead agent.">
          <Table
            head={
              <>
                <Th>Profile</Th><Th>Agent</Th><Th>Symbol</Th><Th>Enabled</Th>
                <Th>Min conf.</Th><Th>Open</Th><Th>Today</Th><Th>Realised P&amp;L</Th>
              </>
            }
          >
            {profiles.data.map((p) => (
              <tr key={p.id} className="border-t border-white/[0.04]">
                <Td>{p.name}</Td>
                <Td><Pill tone={p.agent === 'autonomous-brain' ? 'info' : 'neutral'}>{p.agent}</Pill></Td>
                <Td>{p.symbol}</Td>
                <Td><Pill tone={p.enabled ? 'good' : 'neutral'}>{p.enabled ? 'yes' : 'no'}</Pill></Td>
                <Td className="tabular-nums">{p.policy.minConfidence}</Td>
                <Td className="tabular-nums">{fmtNum(p.openPositions)}</Td>
                <Td className="tabular-nums">{fmtNum(p.intentsToday)}</Td>
                <Td className="tabular-nums">{p.wallet ? fmtNum(p.wallet.realizedPnl) : '—'}</Td>
              </tr>
            ))}
          </Table>
          <p className="border-t border-white/[0.06] px-4 py-2 text-[11px] text-faint">
            <code>openPositions</code> and the wallet figures come from Path A&apos;s tables. The brain&apos;s own
            trades live in <code>AutonomousTrade</code>, which no console surface reads yet.
          </p>
        </Panel>
      )}

      {/* ------------------------------------------------ open positions */}
      <SectionTitle>Open positions</SectionTitle>
      {positions.error ? (
        <Panel><Empty>Could not read the positions: {positions.error}</Empty></Panel>
      ) : positions.data == null ? (
        <Panel><Empty>Reading the positions…</Empty></Panel>
      ) : positions.data.length === 0 ? (
        <Panel>
          <Empty>
            Path A holds no open position. This endpoint reads <code>ExecutionPosition</code>, so a position the
            brain opened does not appear here.
          </Empty>
        </Panel>
      ) : (
        <Panel title={`${positions.data.length} open`}>
          <Table
            head={
              <>
                <Th>Contract</Th><Th>Agent</Th><Th>State</Th><Th>Qty</Th>
                <Th>Entry</Th><Th>Last</Th><Th>Stop</Th><Th>Unrealised</Th>
              </>
            }
          >
            {positions.data.map((p) => (
              <tr key={p.positionId} className="border-t border-white/[0.04]">
                <Td>{p.contractSymbol}</Td>
                <Td><Pill tone={p.agent === 'autonomous-brain' ? 'info' : 'neutral'}>{p.agent}</Pill></Td>
                <Td><Pill tone={p.state === 'OPEN' ? 'good' : 'warn'}>{p.state}</Pill></Td>
                <Td className="tabular-nums">{fmtNum(p.quantity)}</Td>
                <Td className="tabular-nums">{fmtNum(p.entryPrice)}</Td>
                <Td className="tabular-nums" title={p.lastPriceAt ?? undefined}>
                  {p.lastPrice == null ? '—' : fmtNum(p.lastPrice)}
                </Td>
                <Td className="tabular-nums">{fmtNum(p.effectiveStop)}</Td>
                <Td className="tabular-nums">{p.unrealizedPnl == null ? '—' : fmtNum(p.unrealizedPnl)}</Td>
              </tr>
            ))}
          </Table>
        </Panel>
      )}
    </div>
  );
}
