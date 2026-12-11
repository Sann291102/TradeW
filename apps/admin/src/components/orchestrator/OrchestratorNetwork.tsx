'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  admin,
  subscribeToAgentStream,
  type AgentActivityFrame,
  type AgentNode,
  type AgentRunFrame,
  type AgentState,
  type ExecutionLoopStatus,
  type FeedHealthStatus,
  type LabHealth,
  type RunRow,
} from '@/lib/api';
import { TOPOLOGY, resolvePeer, type TopologyEndpoint } from '@/lib/agentTopology';
import { TONE_COLOR, TONE_LABEL, deriveAgentStatus, isFresh, type AgentStatus, type AgentTone } from '@/lib/agentStatus';
import { ago, usePolling } from '@/components/ui';
import { NetworkCanvas, type CanvasEdge, type CanvasNode, type NetworkCanvasHandle, type Particle } from './NetworkCanvas';
import { AgentInspector, EndpointInspector, type InspectedAgent } from './AgentInspector';
import { ActivityStream, type StreamEntry } from './ActivityStream';
import { DailyOperations } from './DailyOperations';

/**
 * The orchestrator network: every agent the server knows, wired as the code
 * wires them, coloured by what was measured.
 *
 * Data, all from existing admin reads (nothing invented client-side):
 *   roster + live state      GET /admin/agents/states       (10 s)
 *   run history              GET /admin/agents/runs          (15 s, 24 h, 200 rows)
 *   live transitions         SSE /admin/stream               (push)
 *   endpoint health          /admin/lab/health, /admin/execution/status, /admin/execution/feed-health
 *   learning                 /admin/execution/learning/*, /admin/execution/calibration
 */

/** How long an SSE state outranks the polled one. Matches the old orbit. */
const STATE_TTL_MS = 6_000;
const MAX_PARTICLES = 48;
const MAX_STREAM = 120;
const RUN_SCAN_LIMIT = 200;

type Filter = 'all' | 'now' | 'worked' | 'silent' | 'problems';

interface LiveState { state: AgentState; detail?: string; peer?: string; at: number }

export interface AgentView extends AgentNode {
  liveState: AgentState;
  liveDetail: string | null;
  status: AgentStatus;
  runs: RunRow[];
}

export function OrchestratorNetwork({ system }: { system: string }) {
  const topology = TOPOLOGY[system];
  const roster = usePolling(() => admin.agentStates(system), [system], 10_000);
  const runs = usePolling(() => admin.runs({ system, hours: 24, limit: RUN_SCAN_LIMIT }), [system], 15_000);
  const lab = usePolling(() => admin.lab.health(), [], 30_000);
  const loop = usePolling(() => admin.execution.status(), [], 15_000);
  const feed = usePolling(() => admin.execution.feedHealth(), [], 30_000);
  const cycles = usePolling(() => admin.execution.learningCycles(30), [], 60_000);

  const [live, setLive] = useState<Record<string, LiveState>>({});
  const [connected, setConnected] = useState(false);
  const [stream, setStream] = useState<StreamEntry[]>([]);
  const [particles, setParticles] = useState<Particle[]>([]);
  const [traffic, setTraffic] = useState<Record<string, number>>({});
  const [pulses, setPulses] = useState<Record<string, number>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const canvasRef = useRef<NetworkCanvasHandle>(null);
  const particleId = useRef(0);
  const rosterNames = useMemo(() => (roster.data ?? []).map((a) => a.name), [roster.data]);
  const rosterRef = useRef<string[]>([]);
  rosterRef.current = rosterNames;

  // Reset everything that belongs to the previous system.
  useEffect(() => {
    setLive({}); setStream([]); setParticles([]); setTraffic({}); setPulses({}); setSelected(null);
  }, [system]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);

  // Seed the stream with the latest persisted transitions, so the panel
  // starts from history rather than blank. Marked as history in the UI.
  const latestRunIds = (runs.data ?? []).slice(0, 2).map((r) => r.runId).join(',');
  const seededFor = useRef<string>('');
  useEffect(() => {
    if (!latestRunIds || seededFor.current === `${system}:${latestRunIds}`) return;
    seededFor.current = `${system}:${latestRunIds}`;
    let alive = true;
    Promise.all(latestRunIds.split(',').map((id) => admin.run(id)))
      .then((results) => {
        if (!alive) return;
        const rows: StreamEntry[] = results.flatMap((r) => (r.activity ?? []).map((a) => ({
          key: `h-${a.id}`, at: Date.parse(a.createdAt), agent: a.agent, kind: 'activity' as const,
          state: a.state, peer: a.peer ?? undefined, detail: a.detail ?? undefined, durationMs: a.durationMs ?? undefined,
          historical: true,
        })));
        setStream((prev) => {
          const seen = new Set(prev.map((p) => p.key));
          return [...prev, ...rows.filter((r) => !seen.has(r.key))].sort((a, b) => b.at - a.at).slice(0, MAX_STREAM);
        });
      })
      .catch(() => { /* the stream stays live-only */ });
    return () => { alive = false; };
  }, [system, latestRunIds]);

  const addParticle = useCallback((edgeId: string, reverse: boolean) => {
    const at = Date.now();
    setTraffic((t) => ({ ...t, [edgeId]: at }));
    setParticles((p) => [...p.filter((x) => at - x.startedAt < 1_400), { id: ++particleId.current, edgeId, reverse, startedAt: at }].slice(-MAX_PARTICLES));
  }, []);

  useEffect(() => {
    if (particles.length === 0) return;
    const id = setTimeout(() => setParticles((p) => p.filter((x) => Date.now() - x.startedAt < 1_400)), 1_500);
    return () => clearTimeout(id);
  }, [particles]);

  useEffect(() => {
    const unsubscribe = subscribeToAgentStream({
      onOpen: () => setConnected(true),
      onError: () => setConnected(false),
      onActivity: (event: AgentActivityFrame) => {
        if (event.system !== system) return;
        setLive((prev) => ({ ...prev, [event.agent]: { state: event.state, detail: event.detail, peer: event.peer, at: Date.now() } }));
        setStream((prev) => [{
          key: `l-${event.runId}-${event.agent}-${event.at}-${event.state}`, at: event.at, agent: event.agent, kind: 'activity' as const,
          state: event.state, peer: event.peer, detail: event.detail, durationMs: event.durationMs,
        }, ...prev].slice(0, MAX_STREAM));
        // A particle only when the frame itself names the other end.
        if ((event.state === 'sending' || event.state === 'receiving') && event.peer) {
          const peer = resolvePeer(system, event.peer, rosterRef.current, event.agent);
          if (!peer) return;
          const edge = TOPOLOGY[system]?.edges.find((e) =>
            (e.from === event.agent && e.to === peer) || (e.from === peer && e.to === event.agent));
          if (edge) {
            const forward = event.state === 'sending' ? edge.from === event.agent : edge.from === peer;
            addParticle(`${edge.from}->${edge.to}`, !forward);
          }
        }
      },
      onRun: (event: AgentRunFrame) => {
        if (event.system !== system) return;
        setStream((prev) => [{
          key: `r-${event.runId}-${event.phase}`, at: event.at, agent: event.trigger ?? 'run', kind: 'run' as const,
          phase: event.phase, status: event.status, durationMs: event.durationMs, symbol: event.symbol,
        }, ...prev].slice(0, MAX_STREAM));
        const trigger = event.trigger ? TOPOLOGY[system]?.runTriggers[event.trigger] : undefined;
        if (event.phase === 'start' && trigger) setPulses((p) => ({ ...p, [trigger]: Date.now() }));
        if (event.phase === 'end') runs.refresh();
      },
    });
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [system, addParticle]);

  // ---- derive every agent's status from measurements --------------------
  const runRows = useMemo(() => runs.data ?? [], [runs.data]);
  const systemReporting = useMemo(
    () => (roster.data ?? []).some((a) => a.transitions24h > 0) || runRows.length > 0,
    [roster.data, runRows],
  );

  const agents: AgentView[] = useMemo(() => (roster.data ?? []).map((a) => {
    const l = live[a.name];
    const fresh = l && isFresh(l.at, now, STATE_TTL_MS);
    const liveState = (fresh ? l.state : a.state) as AgentState;
    const agentRuns = runRows.filter((r) => r.agentsRan?.includes(a.name));
    const status = deriveAgentStatus({
      state: liveState,
      lastSeen: fresh ? new Date(l.at).toISOString() : a.lastSeen,
      lastRunAt: agentRuns[0]?.startedAt ?? null,
      transitions24h: a.transitions24h,
      cadenceMs: topology?.agents[a.name]?.cadenceMs ?? null,
      systemReporting,
      now,
    });
    return { ...a, liveState, liveDetail: (fresh ? l.detail : a.detail) ?? null, status, runs: agentRuns };
  }), [roster.data, live, now, runRows, topology, systemReporting]);

  const endpointHealth = useCallback((ep: TopologyEndpoint): { status: AgentTone; text: string } | null => {
    return readEndpointHealth(ep, { lab: lab.data, loop: loop.data, feed: feed.data, runs: runRows, now });
  }, [lab.data, loop.data, feed.data, runRows, now]);

  // ---- filters ------------------------------------------------------------
  const matches = useCallback((a: AgentView): boolean => {
    const q = query.trim().toLowerCase();
    if (q && !`${a.name} ${a.label} ${a.role}`.toLowerCase().includes(q)) return false;
    const tone = a.status.tone;
    switch (filter) {
      case 'now': return tone === 'processing' || tone === 'transmitting';
      case 'worked': return a.transitions24h > 0 || a.runs.length > 0;
      case 'silent': return tone === 'inactive' || tone === 'unknown';
      case 'problems': return tone === 'failed' || tone === 'waiting';
      default: return true;
    }
  }, [filter, query]);

  const counts = useMemo(() => ({
    total: agents.length,
    now: agents.filter((a) => a.status.tone === 'processing' || a.status.tone === 'transmitting').length,
    worked: agents.filter((a) => a.transitions24h > 0 || a.runs.length > 0).length,
    silent: agents.filter((a) => a.status.tone === 'inactive' || a.status.tone === 'unknown').length,
    problems: agents.filter((a) => a.status.tone === 'failed' || a.status.tone === 'waiting').length,
    unknown: agents.filter((a) => a.status.tone === 'unknown').length,
  }), [agents]);

  // ---- canvas model -------------------------------------------------------
  const labels = useMemo(() => {
    const out: Record<string, string> = {};
    for (const a of agents) out[a.name] = a.label;
    for (const e of topology?.endpoints ?? []) out[e.id] = e.label;
    return out;
  }, [agents, topology]);

  const { nodes, edges } = useMemo(() => {
    const placed: CanvasNode[] = [];
    let unplacedIndex = 0;
    const maxX = Math.max(0, ...Object.values(topology?.agents ?? {}).map((t) => t.x), ...(topology?.endpoints ?? []).map((e) => e.x));
    for (const a of agents) {
      const t = topology?.agents[a.name];
      const x = t?.x ?? maxX + 260;
      const y = t?.y ?? 120 + unplacedIndex++ * 90;
      const centre = topology?.centre === a.name;
      const live = a.status.tone === 'processing' || a.status.tone === 'transmitting';
      placed.push({
        id: a.name,
        kind: centre ? 'centre' : 'agent',
        label: a.label,
        sub: centre ? a.status.label : `${a.status.label} · ${a.status.lastActivityAt ? ago(a.status.lastActivityAt) : a.transitions24h ? `${a.transitions24h} in 24h` : 'no activity seen'}`,
        x, y, tone: a.status.tone, live, dimmed: !matches(a),
      });
    }
    for (const ep of topology?.endpoints ?? []) {
      const h = endpointHealth(ep);
      placed.push({
        id: ep.id, kind: 'endpoint', endpointKind: ep.kind, label: ep.label,
        sub: h ? h.text : 'not instrumented',
        x: ep.x, y: ep.y, tone: h?.status ?? 'unknown', live: false,
        dimmed: filter !== 'all' || query.trim() !== '',
        pulsedAt: pulses[ep.id],
      });
    }
    const ids = new Set(placed.map((n) => n.id));
    const dimmedIds = new Set(placed.filter((n) => n.dimmed).map((n) => n.id));
    const e: CanvasEdge[] = (topology?.edges ?? [])
      // Both ends must be drawn. Endpoints always are; an agent only when the
      // roster names it. Endpoint-to-endpoint wiring (a trigger feeding a
      // service) is kept, or a whole trigger chain would vanish.
      .filter((x) => ids.has(x.from) && ids.has(x.to))
      .map((x) => ({
        id: `${x.from}->${x.to}`, from: x.from, to: x.to, kind: x.kind, label: x.label,
        lastTrafficAt: traffic[`${x.from}->${x.to}`] ?? null,
        dimmed: dimmedIds.has(x.from) && dimmedIds.has(x.to),
      }));
    return { nodes: placed, edges: e };
  }, [agents, topology, matches, endpointHealth, traffic, pulses, filter, query]);

  const selectedAgent = agents.find((a) => a.name === selected) ?? null;
  const selectedEndpoint = topology?.endpoints.find((e) => e.id === selected) ?? null;
  const centre = agents.find((a) => a.name === topology?.centre);
  const silentCause = topology?.silentCause && !systemReporting ? topology.silentCause : null;

  const inspected: InspectedAgent | null = selectedAgent ? {
    name: selectedAgent.name, label: selectedAgent.label, role: selectedAgent.role, status: selectedAgent.status,
    detail: selectedAgent.liveDetail, lastSeen: selectedAgent.lastSeen, transitions24h: selectedAgent.transitions24h,
    runs: selectedAgent.runs, runsScanned: runRows.length, topo: topology?.agents[selectedAgent.name] ?? null,
  } : null;

  const loading = roster.loading && !roster.data;

  return (
    <div className="space-y-3">
      <section className="admin-card overflow-hidden rounded-xl border border-white/[0.07] bg-[#060a11]/80 backdrop-blur-sm">
        <header className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-white/[0.06] px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-[13px] font-semibold tracking-wide">
              {topology?.centre ? 'Sentinel Orchestrator' : system === 'autonomous' ? 'Autonomous Brain' : 'Agent network'}
            </h2>
            <p className="text-[11px] text-muted">
              {loading ? 'Loading roster…' : roster.error ? `Roster unavailable: ${roster.error}` : `${counts.total} registered agents · ${centre ? `orchestrator ${centre.status.label.toLowerCase()}` : 'no central agent in this system'}`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter agents">
            <Chip active={filter === 'all'} onClick={() => setFilter('all')} label="All" value={counts.total} />
            <Chip active={filter === 'now'} onClick={() => setFilter('now')} label="Working now" value={counts.now} color={TONE_COLOR.processing} />
            <Chip active={filter === 'worked'} onClick={() => setFilter('worked')} label="Worked · 24 h" value={counts.worked} color={TONE_COLOR.operational} />
            <Chip active={filter === 'problems'} onClick={() => setFilter('problems')} label="Delayed / failed" value={counts.problems} color={TONE_COLOR.waiting} />
            <Chip active={filter === 'silent'} onClick={() => setFilter('silent')} label={counts.unknown ? 'Not measured' : 'Silent · 24 h'} value={counts.silent} color={TONE_COLOR.inactive} />
          </div>

          <div className="ml-auto flex items-center gap-2">
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find agent…" aria-label="Find agent"
              className="w-[150px] rounded-md border border-white/10 bg-black/40 px-2 py-1 text-[11.5px] outline-none placeholder:text-faint focus:border-teal" />
            <div className="flex overflow-hidden rounded-md border border-white/10">
              <IconButton label="Zoom out" onClick={() => canvasRef.current?.zoomBy(1 / 1.25)}>−</IconButton>
              <IconButton label="Fit to view" onClick={() => canvasRef.current?.fit()}>⤢</IconButton>
              <IconButton label="Zoom in" onClick={() => canvasRef.current?.zoomBy(1.25)}>+</IconButton>
            </div>
            <span className="flex items-center gap-1.5 text-[10.5px] text-muted" title="Server-Sent Events from /admin/stream">
              <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-up' : 'bg-down'}`} aria-hidden />
              {connected ? 'stream live' : 'stream reconnecting'}
            </span>
          </div>
        </header>

        {silentCause && (
          <div className="flex gap-2.5 border-b border-amber/20 bg-amber/[0.06] px-4 py-2.5 text-[11.5px] leading-relaxed">
            <span className="mt-0.5 text-amber" aria-hidden>●</span>
            <p><b className="font-semibold text-amber">No telemetry from any agent in this system for 24 h.</b>{' '}
              <span className="text-muted">Grey dashed nodes are unmeasured, not idle. Cause, found in the code: {silentCause}</span></p>
          </div>
        )}

        <div className="grid lg:grid-cols-[1fr_360px]">
          <div className="relative min-w-0 border-white/[0.06] lg:border-r">
            <NetworkCanvas
              ref={canvasRef}
              nodes={nodes}
              edges={edges}
              lanes={topology?.lanes ?? []}
              particles={particles}
              selected={selected}
              onSelect={setSelected}
              fitKey={system}
              height={680}
            />
            <Legend />
          </div>
          <aside className="h-[680px] min-h-0 border-t border-white/[0.06] lg:border-t-0">
            {inspected ? (
              <AgentInspector agent={inspected} system={system} topology={topology} cycles={cycles.data} labels={labels} onClose={() => setSelected(null)} />
            ) : selectedEndpoint ? (
              <EndpointInspector endpoint={selectedEndpoint} health={endpointHealth(selectedEndpoint)} onClose={() => setSelected(null)} />
            ) : (
              <ActivityStream entries={stream} labels={labels} connected={connected} onSelectAgent={setSelected} />
            )}
          </aside>
        </div>
      </section>

      <DailyOperations
        system={system}
        agents={agents}
        runs={runRows}
        runsError={runs.error}
        topology={topology}
        cycles={cycles.data}
        cyclesError={cycles.error}
        endpointHealth={endpointHealth}
        onSelect={setSelected}
      />
    </div>
  );
}

/** Health of a non-agent endpoint, from the admin read the topology names. */
export function readEndpointHealth(
  ep: TopologyEndpoint,
  src: { lab: LabHealth | null; loop: ExecutionLoopStatus | null; feed: FeedHealthStatus | null; runs: RunRow[]; now: number },
): { status: AgentTone; text: string } | null {
  switch (ep.health) {
    case 'lab:sentinel':
    case 'lab:market-data':
    case 'lab:database': {
      const dep = src.lab?.dependencies.find((d) => d.name === ep.health!.slice(4));
      if (!dep) return null;
      const status: AgentTone = dep.status === 'ok' ? 'operational' : dep.status === 'degraded' ? 'waiting' : 'failed';
      return { status, text: `${dep.status} · ${dep.detail}` };
    }
    case 'feed': {
      const read = src.feed?.read;
      if (!read) return null;
      const status: AgentTone = read.health === 'ticking' ? 'operational' : read.health === 'silent' ? 'waiting' : 'failed';
      return { status, text: `${read.health}${read.ageMs != null ? ` · last tick ${Math.round(read.ageMs / 1000)} s ago` : ''}` };
    }
    case 'execution-loop': {
      const l = src.loop;
      if (!l) return null;
      if (!l.enabled) return { status: 'inactive', text: 'disabled (PAPER_EXECUTION_ENABLED off)' };
      if (!l.lastEvaluateAt) return { status: 'waiting', text: 'enabled, no evaluation yet' };
      const age = src.now - Date.parse(l.lastEvaluateAt);
      const limit = (l.intervalMs ?? 30_000) * 3;
      return age > limit
        ? { status: 'waiting', text: `overdue · last evaluate ${ago(l.lastEvaluateAt)}` }
        : { status: 'operational', text: `last evaluate ${ago(l.lastEvaluateAt)}` };
    }
    case 'runs': {
      const last = src.runs[0];
      if (!last) return { status: 'inactive', text: 'no run in 24 h' };
      const age = src.now - Date.parse(last.startedAt);
      return age > 150_000
        ? { status: 'waiting', text: `last pass ${ago(last.startedAt)}` }
        : { status: 'operational', text: `last pass ${ago(last.startedAt)}` };
    }
    default:
      return null;
  }
}

function Chip({ active, onClick, label, value, color }: { active: boolean; onClick: () => void; label: string; value: number; color?: string }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active}
      className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
        active ? 'border-teal/40 bg-teal/10 text-text' : 'border-white/[0.08] text-muted hover:border-white/20 hover:text-text'
      }`}>
      {color && <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} aria-hidden />}
      {label}
      <span className="num font-semibold">{value}</span>
    </button>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className="w-7 bg-black/40 py-0.5 text-[13px] text-muted transition-colors hover:bg-white/[0.06] hover:text-text">
      {children}
    </button>
  );
}

function Legend() {
  const tones: AgentTone[] = ['operational', 'processing', 'transmitting', 'waiting', 'failed', 'inactive'];
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-white/[0.06] bg-black/60 px-3 py-1.5 text-[10px] text-muted backdrop-blur">
      {tones.map((t) => (
        <span key={t} className="flex items-center gap-1">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: TONE_COLOR[t] }} />
          {TONE_LABEL[t]}
        </span>
      ))}
      <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full border border-dashed border-slate-500" />Unknown</span>
      <span className="text-faint">· dashed edge = wired in code, no traffic · solid = real traffic in last 10 s</span>
    </div>
  );
}
