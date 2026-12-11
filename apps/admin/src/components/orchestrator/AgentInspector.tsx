'use client';

import { useEffect, useState } from 'react';
import { admin, type AgentActivityRow, type LearningCycleRow, type RunRow } from '@/lib/api';
import { TONE_COLOR, type AgentStatus } from '@/lib/agentStatus';
import type { SystemTopology, TopologyAgent, TopologyEndpoint } from '@/lib/agentTopology';
import { ago, fmtMs } from '@/components/ui';

/** How many of the agent's most recent runs the inspector opens. */
const TIMELINE_RUNS = 6;

export interface InspectedAgent {
  name: string;
  label: string;
  role: string;
  status: AgentStatus;
  detail: string | null;
  lastSeen: string | null;
  transitions24h: number;
  runs: RunRow[];
  runsScanned: number;
  topo: TopologyAgent | null;
}

export function AgentInspector({ agent, system, topology, cycles, labels, onClose }: {
  agent: InspectedAgent;
  system: string;
  topology: SystemTopology | undefined;
  cycles: LearningCycleRow[] | null;
  labels: Record<string, string>;
  onClose: () => void;
}) {
  const [timeline, setTimeline] = useState<AgentActivityRow[] | null>(null);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const runIds = agent.runs.slice(0, TIMELINE_RUNS).map((r) => r.runId).join(',');

  // Only on open: the run timelines are the one per-agent history the API
  // keeps, and fetching them for every node on every poll would be waste.
  useEffect(() => {
    let alive = true;
    setTimeline(null);
    setTimelineError(null);
    if (!runIds) { setTimeline([]); return; }
    Promise.all(runIds.split(',').map((id) => admin.run(id)))
      .then((results) => {
        if (!alive) return;
        const rows = results.flatMap((r) => r.activity ?? []).filter((a) => a.agent === agent.name);
        rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        setTimeline(rows);
      })
      .catch((err: unknown) => { if (alive) setTimelineError(err instanceof Error ? err.message : 'Request failed'); });
    return () => { alive = false; };
  }, [agent.name, runIds]);

  const topo = agent.topo;
  const upstream = topology?.edges.filter((e) => e.to === agent.name) ?? [];
  const downstream = topology?.edges.filter((e) => e.from === agent.name) ?? [];
  const errors = timeline?.filter((t) => t.state === 'error') ?? [];
  const durations = (timeline ?? []).map((t) => t.durationMs).filter((d): d is number => typeof d === 'number' && d >= 0);
  const avgMs = durations.length ? durations.reduce((s, d) => s + d, 0) / durations.length : null;
  const maxMs = durations.length ? Math.max(...durations) : null;
  const erroredRuns = agent.runs.filter((r) => r.status === 'error').length;
  const agentCycles = (cycles ?? []).filter((c) => c.agent === agent.name);
  const color = TONE_COLOR[agent.status.tone];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-start gap-3 border-b border-white/[0.06] px-4 py-3">
        <span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color, boxShadow: `0 0 10px ${color}` }} aria-hidden />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[13.5px] font-semibold">{agent.label}</h3>
          <p className="font-mono text-[10.5px] text-faint">{system}/{agent.name}</p>
        </div>
        <button type="button" onClick={onClose} className="rounded px-1.5 text-[16px] leading-none text-muted hover:text-text" aria-label="Close inspector">×</button>
      </header>

      <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 py-3 text-[11.5px]">
        <section>
          <div className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em]"
            style={{ borderColor: `${color}55`, color }}>
            {agent.status.label}
          </div>
          <p className="mt-1.5 leading-relaxed text-muted">{agent.status.reason}</p>
          <p className="mt-2 leading-relaxed text-text/90">{agent.role}</p>
        </section>

        <section>
          <Label>Current task</Label>
          {agent.detail ? (
            <p className="rounded-md border border-white/[0.06] bg-black/30 px-2.5 py-1.5 font-mono text-[10.5px] text-teal">{agent.detail}</p>
          ) : (
            <p className="text-faint">Nothing reported inside the live window.</p>
          )}
        </section>

        <dl className="grid grid-cols-2 gap-x-3 gap-y-2.5">
          <Fact label="Last heartbeat" value={agent.lastSeen ? ago(agent.lastSeen) : 'outside live window'} hint="lastSeen: the server only reports it inside its recency window" />
          <Fact label="Last run" value={agent.runs[0] ? ago(agent.runs[0].startedAt) : `not in last ${agent.runsScanned} runs`} />
          <Fact label="Transitions · 24 h" value={agent.transitions24h.toLocaleString()} />
          <Fact label={`Runs · last ${agent.runsScanned}`} value={`${agent.runs.length}${erroredRuns ? ` · ${erroredRuns} errored` : ''}`} />
          <Fact label="Avg step time" value={avgMs != null ? fmtMs(avgMs) : '—'} hint="Mean durationMs over the transitions below" />
          <Fact label="Slowest step" value={maxMs != null ? fmtMs(maxMs) : '—'} />
        </dl>

        {topo ? (
          <section className="space-y-2.5">
            <Row label="Trigger">{topo.trigger}</Row>
            <Row label="Cadence">{topo.cadenceMs ? `every ${Math.round(topo.cadenceMs / 1000)} s` : 'event-driven (no fixed interval)'}</Row>
            <Row label="Source"><span className="break-all font-mono text-[10.5px]">{topo.source}</span></Row>
            <Row label="Consumes">{topo.consumes.join('; ')}</Row>
            <Row label="Produces">{topo.produces.join('; ')}</Row>
            <Row label="Stores in">{topo.storesIn.length ? topo.storesIn.join(', ') : 'nothing of its own'}</Row>
          </section>
        ) : (
          <p className="text-amber">This agent is in the server roster but not yet placed in the topology map, so its wiring is not shown.</p>
        )}

        {(upstream.length > 0 || downstream.length > 0) && (
          <section>
            <Label>Connections <span className="normal-case tracking-normal text-faint">(read from code)</span></Label>
            <ul className="space-y-1">
              {upstream.map((e) => (
                <li key={`u-${e.from}`} className="flex gap-1.5"><span className="text-faint">←</span><span><b className="font-medium">{labels[e.from] ?? e.from}</b> <span className="text-faint">· {e.label}</span></span></li>
              ))}
              {downstream.map((e) => (
                <li key={`d-${e.to}`} className="flex gap-1.5"><span className="text-faint">→</span><span><b className="font-medium">{labels[e.to] ?? e.to}</b> <span className="text-faint">· {e.label}</span></span></li>
              ))}
            </ul>
          </section>
        )}

        <section>
          <Label>Execution history <span className="normal-case tracking-normal text-faint">(last {Math.min(TIMELINE_RUNS, agent.runs.length)} runs)</span></Label>
          {timelineError ? (
            <p className="text-down">Could not load run timelines: {timelineError}</p>
          ) : timeline == null ? (
            <p className="text-faint">Loading…</p>
          ) : timeline.length === 0 ? (
            <p className="text-faint">No recorded transitions. Nothing persisted for this agent in the runs the API returned.</p>
          ) : (
            <ul className="divide-y divide-white/[0.04] rounded-md border border-white/[0.06]">
              {timeline.slice(0, 40).map((t) => (
                <li key={t.id} className="flex items-start gap-2 px-2 py-1.5">
                  <span className={`admin-orb mt-1 block h-2 w-2 shrink-0 admin-orb--${t.state}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-1.5">
                      <span className="text-[10px] uppercase tracking-[0.1em] text-muted">{t.state}</span>
                      {t.peer && <span className="text-[10px] text-faint">→ {t.peer}</span>}
                      {t.durationMs != null && <span className="num text-[10px] text-faint">{fmtMs(t.durationMs)}</span>}
                    </div>
                    {t.detail && <div className="break-words text-[10.5px] text-faint">{t.detail}</div>}
                  </div>
                  <span className="num shrink-0 text-[10px] text-faint">{new Date(t.createdAt).toLocaleTimeString([], { hour12: false })}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <Label>Errors</Label>
          {timeline == null ? <p className="text-faint">—</p> : errors.length === 0 ? (
            <p className="text-faint">No error transitions in these runs{erroredRuns ? `, but ${erroredRuns} of its runs ended in error` : ''}.</p>
          ) : (
            <ul className="space-y-1">{errors.map((e) => <li key={e.id} className="text-down">{ago(e.createdAt)} · {e.detail ?? 'error'}</li>)}</ul>
          )}
        </section>

        <section>
          <Label>Learning records</Label>
          {agentCycles.length > 0 ? (
            <ul className="space-y-1">
              {agentCycles.slice(0, 5).map((c) => (
                <li key={c.id} className="flex justify-between gap-2">
                  <span>{c.sessionDate.slice(0, 10)} review</span>
                  <span className="num text-muted">{c.tradesAnalysed} trades · {c.wins}W/{c.losses}L · {c.rejectedSetups} rejected</span>
                </li>
              ))}
              <li className="pt-1 text-[10.5px] text-faint">The daily cycle reviews and proposes; it changes nothing by itself. Promotion is an operator act.</li>
            </ul>
          ) : (
            <p className="text-faint">No learning records are exposed for this agent.</p>
          )}
        </section>
      </div>
    </div>
  );
}

export function EndpointInspector({ endpoint, health, onClose }: {
  endpoint: TopologyEndpoint;
  health: { status: AgentStatus['tone']; text: string } | null;
  onClose: () => void;
}) {
  const color = health ? TONE_COLOR[health.status] : TONE_COLOR.unknown;
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-start gap-3 border-b border-white/[0.06] px-4 py-3">
        <span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} aria-hidden />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[13.5px] font-semibold">{endpoint.label}</h3>
          <p className="text-[10.5px] uppercase tracking-[0.12em] text-faint">{endpoint.kind} · not an agent</p>
        </div>
        <button type="button" onClick={onClose} className="rounded px-1.5 text-[16px] leading-none text-muted hover:text-text" aria-label="Close inspector">×</button>
      </header>
      <div className="space-y-3 px-4 py-3 text-[11.5px]">
        <p className="leading-relaxed text-muted">{endpoint.description}</p>
        <div>
          <Label>Health</Label>
          <p style={{ color }}>{health ? health.text : 'No admin read reports this unit’s health, so it is not instrumented.'}</p>
        </div>
      </div>
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <div className="mb-1.5 text-[9.5px] font-semibold uppercase tracking-[0.14em] text-faint">{children}</div>;
}

function Fact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div title={hint}>
      <dt className="text-[10px] text-faint">{label}</dt>
      <dd className="num text-[12px]">{value}</dd>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[78px_1fr] gap-2">
      <span className="text-faint">{label}</span>
      <span className="leading-relaxed text-text/90">{children}</span>
    </div>
  );
}
