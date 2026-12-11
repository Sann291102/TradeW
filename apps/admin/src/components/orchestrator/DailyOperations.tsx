'use client';

import { useMemo } from 'react';
import type { LearningCycleRow, RunRow } from '@/lib/api';
import { TONE_COLOR, type AgentTone } from '@/lib/agentStatus';
import type { SystemTopology, TopologyEndpoint } from '@/lib/agentTopology';
import { ago, fmtMs } from '@/components/ui';
import type { AgentView } from './OrchestratorNetwork';

/**
 * "Did it work today?" for every agent, from rows the API already keeps.
 *
 * "24 h" is a rolling window ending now, not the calendar day: the roster's
 * `transitions24h` is computed that way server-side, and relabelling it
 * "today" would be a claim the data does not make.
 */
export function DailyOperations({ system, agents, runs, runsError, topology, cycles, cyclesError, endpointHealth, onSelect }: {
  system: string;
  agents: AgentView[];
  runs: RunRow[];
  runsError: string | null;
  topology: SystemTopology | undefined;
  cycles: LearningCycleRow[] | null;
  cyclesError: string | null;
  endpointHealth: (ep: TopologyEndpoint) => { status: AgentTone; text: string } | null;
  onSelect: (id: string) => void;
}) {
  const runStats = useMemo(() => {
    const errored = runs.filter((r) => r.status === 'error').length;
    const durations = runs.map((r) => r.durationMs).filter((d): d is number => typeof d === 'number');
    const avg = durations.length ? durations.reduce((s, d) => s + d, 0) / durations.length : null;
    const oldest = runs.length ? runs[runs.length - 1].startedAt : null;
    return { errored, avg, oldest };
  }, [runs]);

  const verdict = (a: AgentView): { text: string; tone: AgentTone } => {
    if (a.status.tone === 'unknown') return { text: 'Not measured', tone: 'unknown' };
    if (a.transitions24h > 0 || a.runs.length > 0) return { text: 'Worked', tone: 'operational' };
    return { text: 'No activity', tone: 'inactive' };
  };

  const latestSession = cycles?.[0]?.sessionDate?.slice(0, 10) ?? null;
  const latestCycles = latestSession ? (cycles ?? []).filter((c) => c.sessionDate.slice(0, 10) === latestSession) : [];

  return (
    <div className="grid gap-3 xl:grid-cols-[1fr_380px]">
      <section className="admin-card overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.02]">
        <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-white/[0.06] px-4 py-2.5">
          <div>
            <h3 className="text-[12.5px] font-semibold tracking-wide">Daily operations</h3>
            <p className="text-[10.5px] text-faint">Rolling 24 h · every registered agent, including the ones that did nothing</p>
          </div>
          <p className="text-[10.5px] text-muted">
            {runsError ? <span className="text-down">Runs unavailable: {runsError}</span> : (
              <>{runs.length} runs{runs.length >= 200 ? ' (newest 200)' : ''}{runStats.oldest ? ` since ${ago(runStats.oldest)}` : ''}
                {' · '}{runStats.errored} errored{runStats.avg != null ? ` · avg ${fmtMs(runStats.avg)}` : ''}</>
            )}
          </p>
        </header>
        <div className="overflow-auto">
          <table className="w-full text-[11.5px]">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-[0.1em] text-faint">
                <th className="px-4 py-2 font-medium">Agent</th>
                <th className="px-2 py-2 font-medium">Status</th>
                <th className="px-2 py-2 font-medium">Schedule</th>
                <th className="px-2 py-2 font-medium">Last activity</th>
                <th className="px-2 py-2 text-right font-medium">Transitions</th>
                <th className="px-2 py-2 text-right font-medium">Runs</th>
                <th className="px-2 py-2 text-right font-medium">Errored</th>
                <th className="px-4 py-2 font-medium">24 h</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => {
                const v = verdict(a);
                const cadence = topology?.agents[a.name]?.cadenceMs;
                const errored = a.runs.filter((r) => r.status === 'error').length;
                return (
                  <tr key={a.name} onClick={() => onSelect(a.name)} className="cursor-pointer border-t border-white/[0.04] hover:bg-white/[0.03]">
                    <td className="px-4 py-1.5">
                      <div className="font-medium">{a.label}</div>
                      <div className="font-mono text-[10px] text-faint">{a.name}</div>
                    </td>
                    <td className="px-2 py-1.5">
                      <span className="inline-flex items-center gap-1.5" title={a.status.reason}>
                        <span className="h-1.5 w-1.5 rounded-full" style={{ background: TONE_COLOR[a.status.tone] }} />
                        {a.status.label}
                      </span>
                    </td>
                    <td className="px-2 py-1.5 text-muted">{cadence ? `every ${Math.round(cadence / 1000)} s` : 'event-driven'}</td>
                    <td className="num px-2 py-1.5 text-muted">{a.status.lastActivityAt ? ago(a.status.lastActivityAt) : '—'}</td>
                    <td className="num px-2 py-1.5 text-right">{a.transitions24h.toLocaleString()}</td>
                    <td className="num px-2 py-1.5 text-right">{a.runs.length}</td>
                    <td className="num px-2 py-1.5 text-right">{errored ? <span className="text-down">{errored}</span> : <span className="text-faint">0</span>}</td>
                    <td className="px-4 py-1.5" style={{ color: TONE_COLOR[v.tone] }}>{v.text}</td>
                  </tr>
                );
              })}
              {agents.length === 0 && (
                <tr><td colSpan={8} className="px-4 py-6 text-center text-faint">No roster for {system}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="flex flex-col gap-3">
        <section className="admin-card rounded-xl border border-white/[0.07] bg-white/[0.02]">
          <header className="border-b border-white/[0.06] px-4 py-2.5">
            <h3 className="text-[12.5px] font-semibold tracking-wide">Triggers, sources and sinks</h3>
            <p className="text-[10.5px] text-faint">Health from the admin read named on each; none is guessed</p>
          </header>
          <ul className="divide-y divide-white/[0.04]">
            {(topology?.endpoints ?? []).map((ep) => {
              const h = endpointHealth(ep);
              return (
                <li key={ep.id}>
                  <button type="button" onClick={() => onSelect(ep.id)} className="flex w-full items-start gap-2.5 px-4 py-2 text-left hover:bg-white/[0.03]">
                    <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: TONE_COLOR[h?.status ?? 'unknown'] }} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[11.5px] font-medium">{ep.label}</span>
                      <span className="block truncate text-[10.5px] text-faint">{h ? h.text : 'not instrumented'}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="admin-card rounded-xl border border-white/[0.07] bg-white/[0.02]">
          <header className="border-b border-white/[0.06] px-4 py-2.5">
            <h3 className="text-[12.5px] font-semibold tracking-wide">Learning pipeline</h3>
            <p className="text-[10.5px] text-faint">End-of-session reviews of paper trades (proposes only)</p>
          </header>
          <div className="space-y-2 px-4 py-3 text-[11.5px]">
            {cyclesError ? <p className="text-down">Unavailable: {cyclesError}</p> : !cycles ? <p className="text-faint">Loading…</p> : cycles.length === 0 ? (
              <p className="text-faint">No learning cycle has ever run.</p>
            ) : (
              <>
                <p>Last review <b className="font-semibold">{latestSession}</b> · {ago(cycles[0].createdAt)}</p>
                <ul className="space-y-1">
                  {latestCycles.map((c) => (
                    <li key={c.id} className="flex justify-between gap-2 text-muted">
                      <span className="truncate font-mono text-[10.5px]">{c.agent} · {c.profileId.slice(0, 8)}</span>
                      <span className="num shrink-0">{c.tradesAnalysed} trades · {c.wins}W/{c.losses}L</span>
                    </li>
                  ))}
                </ul>
                <p className="text-[10.5px] leading-relaxed text-faint">
                  {cycles.length} reviews on record. A review can propose an improvement; only an operator can promote one, so no result changes an agent automatically.
                </p>
              </>
            )}
            <p className="border-t border-white/[0.05] pt-2 text-[10.5px] leading-relaxed text-faint">
              Not exposed by the admin API, so not shown here: embedding health, outcome tagging of Sentinel pattern occurrences, and heartbeats of Sentinel&apos;s own background loops.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
