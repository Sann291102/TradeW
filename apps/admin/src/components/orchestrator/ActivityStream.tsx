'use client';

import type { AgentState } from '@/lib/api';
import { fmtMs } from '@/components/ui';

/**
 * Every line here is a real AgentActivity transition or AgentRun boundary:
 * live ones from the SSE stream, and (marked "history") the persisted
 * transitions of the latest two runs, so the panel does not open blank.
 * Nothing is composed client-side to make the stream look busy.
 */
export interface StreamEntry {
  key: string;
  at: number;
  agent: string;
  kind: 'activity' | 'run';
  state?: AgentState;
  peer?: string;
  detail?: string;
  durationMs?: number;
  phase?: 'start' | 'end';
  status?: 'ok' | 'error';
  symbol?: string;
  historical?: boolean;
}

function describe(e: StreamEntry, labels: Record<string, string>): string {
  const peer = e.peer ? labels[e.peer] ?? e.peer : null;
  if (e.kind === 'run') {
    if (e.phase === 'start') return `Run started${e.symbol ? ` · ${e.symbol}` : ''}`;
    return `Run ended · ${e.status ?? 'ok'}${e.durationMs != null ? ` · ${fmtMs(e.durationMs)}` : ''}`;
  }
  switch (e.state) {
    case 'thinking': return e.detail ? `Started: ${e.detail}` : 'Started work';
    case 'sending': return `Sent result${peer ? ` to ${peer}` : ''}${e.durationMs != null ? ` · ${fmtMs(e.durationMs)}` : ''}`;
    case 'receiving': return `Received from ${peer ?? 'peer'}`;
    case 'done': return e.detail ? `Finished: ${e.detail}` : 'Finished';
    case 'error': return `Failed${e.detail ? `: ${e.detail}` : ''}`;
    case 'queued': return 'Queued';
    default: return e.detail ? `Idle: ${e.detail}` : 'Idle';
  }
}

export function ActivityStream({ entries, labels, connected, onSelectAgent }: {
  entries: StreamEntry[];
  labels: Record<string, string>;
  connected: boolean;
  onSelectAgent: (name: string) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center justify-between border-b border-white/[0.06] px-4 py-3">
        <div>
          <h3 className="text-[12.5px] font-semibold tracking-wide">Live activity</h3>
          <p className="text-[10.5px] text-faint">Real transitions only · click an agent for detail</p>
        </div>
        <span className="text-[10px] text-muted">{entries.length} events</span>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {entries.length === 0 ? (
          <p className="px-4 py-10 text-center text-[11.5px] leading-relaxed text-faint">
            {connected
              ? 'No agent in this system has reported a transition since this page opened, and no persisted run was found to show.'
              : 'Connecting to the live stream…'}
          </p>
        ) : (
          <ul>
            {entries.map((e) => (
              <li key={e.key} className={`flex items-start gap-2.5 border-b border-white/[0.04] px-3 py-1.5 ${e.historical ? 'opacity-70' : 'admin-row-flash'}`}>
                <span className={`admin-orb mt-1 block h-2 w-2 shrink-0 admin-orb--${e.kind === 'run' ? (e.status === 'error' ? 'error' : 'done') : e.state}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-1.5">
                    {e.kind === 'run' ? (
                      <span className="truncate text-[11.5px] font-medium text-muted">trigger · {e.agent}</span>
                    ) : (
                      <button type="button" onClick={() => onSelectAgent(e.agent)} className="truncate text-left text-[11.5px] font-medium hover:text-teal">
                        {labels[e.agent] ?? e.agent}
                      </button>
                    )}
                    {e.historical && <span className="text-[9px] uppercase tracking-[0.1em] text-faint">history</span>}
                  </div>
                  <div className="break-words text-[10.5px] text-faint">{describe(e, labels)}</div>
                </div>
                <span className="num shrink-0 text-[10px] text-faint">{new Date(e.at).toLocaleTimeString([], { hour12: false })}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
