'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'framer-motion';
import { MAX_ZOOM, MIN_ZOOM, fitCamera, screenToWorld, type Camera } from '@/lib/graphLayout';
import { TONE_COLOR, type AgentTone } from '@/lib/agentStatus';
import type { EdgeKind, TopologyLane } from '@/lib/agentTopology';

/**
 * The orchestrator network, drawn in SVG.
 *
 * SVG rather than the console's canvas renderer (`components/graph`) because
 * this view holds tens of nodes, not hundreds, and every node needs crisp,
 * selectable, accessible text. The camera maths (fit, zoom limits,
 * screen→world) are the graph console's, imported rather than re-derived, so
 * both views pan and zoom the same way.
 *
 * Nothing here moves on a timer. A particle exists only because a real SSE
 * frame named both ends of an edge, and a node glows only while its real state
 * is `thinking`/`sending`/`receiving`. An idle network is drawn idle.
 */

export interface CanvasNode {
  id: string;
  kind: 'agent' | 'centre' | 'endpoint';
  endpointKind?: 'trigger' | 'source' | 'sink' | 'service';
  label: string;
  sub: string;
  x: number;
  y: number;
  tone: AgentTone;
  /** Live: the agent's real state is an active one right now. */
  live: boolean;
  dimmed: boolean;
  /** Short-lived highlight from a real run-start frame. */
  pulsedAt?: number;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  label: string;
  /** ms timestamp of the last real frame that travelled this edge. */
  lastTrafficAt: number | null;
  dimmed: boolean;
}

export interface Particle {
  id: number;
  edgeId: string;
  /** true when the frame moved against the edge direction (`receiving`). */
  reverse: boolean;
  startedAt: number;
}

export interface NetworkCanvasHandle {
  fit: () => void;
  zoomBy: (factor: number) => void;
}

const AGENT_W = 200;
const AGENT_H = 58;
const END_W = 190;
const END_H = 46;
const CENTRE_R = 60;
const PARTICLE_MS = 1_200;
const TRAFFIC_GLOW_MS = 10_000;
const PULSE_MS = 2_000;

function sizeOf(node: CanvasNode): { w: number; h: number } {
  if (node.kind === 'centre') return { w: CENTRE_R * 2, h: CENTRE_R * 2 };
  if (node.kind === 'endpoint') return { w: END_W, h: END_H };
  return { w: AGENT_W, h: AGENT_H };
}

interface Curve { p0: [number, number]; c1: [number, number]; c2: [number, number]; p1: [number, number] }

/** Bezier between the facing sides of two nodes. Anchors sit on the node edge so arrowheads stay visible. */
function curveBetween(a: CanvasNode, b: CanvasNode): Curve {
  const sa = sizeOf(a);
  const sb = sizeOf(b);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) >= Math.abs(dy) * 0.55) {
    const dir = Math.sign(dx) || 1;
    const p0: [number, number] = [a.x + (dir * sa.w) / 2, a.y];
    const p1: [number, number] = [b.x - (dir * sb.w) / 2, b.y];
    const k = Math.max(40, Math.abs(p1[0] - p0[0]) * 0.45);
    return { p0, c1: [p0[0] + dir * k, p0[1]], c2: [p1[0] - dir * k, p1[1]], p1 };
  }
  const dir = Math.sign(dy) || 1;
  const p0: [number, number] = [a.x, a.y + (dir * sa.h) / 2];
  const p1: [number, number] = [b.x, b.y - (dir * sb.h) / 2];
  const k = Math.max(30, Math.abs(p1[1] - p0[1]) * 0.45);
  return { p0, c1: [p0[0], p0[1] + dir * k], c2: [p1[0], p1[1] - dir * k], p1 };
}

function pathOf(c: Curve): string {
  return `M ${c.p0[0]} ${c.p0[1]} C ${c.c1[0]} ${c.c1[1]}, ${c.c2[0]} ${c.c2[1]}, ${c.p1[0]} ${c.p1[1]}`;
}

function pointAt(c: Curve, t: number): [number, number] {
  const u = 1 - t;
  const x = u * u * u * c.p0[0] + 3 * u * u * t * c.c1[0] + 3 * u * t * t * c.c2[0] + t * t * t * c.p1[0];
  const y = u * u * u * c.p0[1] + 3 * u * u * t * c.c1[1] + 3 * u * t * t * c.c2[1] + t * t * t * c.p1[1];
  return [x, y];
}

const EDGE_COLOR: Record<EdgeKind, string> = {
  data: 'rgb(96 165 250)',
  trigger: 'rgb(148 163 184)',
  report: 'rgb(45 212 191)',
  veto: 'rgb(240 165 60)',
  order: 'rgb(167 139 250)',
};

export const NetworkCanvas = forwardRef<NetworkCanvasHandle, {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  lanes: TopologyLane[];
  particles: Particle[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  fitKey: string;
  height: number;
}>(function NetworkCanvas({ nodes, edges, lanes, particles, selected, onSelect, fitKey, height }, ref) {
  const reduce = useReducedMotion();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 900, height });
  const [camera, setCamera] = useState<Camera>({ x: 0, y: 0, zoom: 1 });
  const drag = useRef<{ x: number; y: number; cam: Camera; moved: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const curves = useMemo(() => {
    const out = new Map<string, Curve>();
    for (const e of edges) {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (a && b) out.set(e.id, curveBetween(a, b));
    }
    return out;
  }, [edges, byId]);

  const bounds = useMemo(() => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      const s = sizeOf(n);
      minX = Math.min(minX, n.x - s.w / 2); maxX = Math.max(maxX, n.x + s.w / 2);
      minY = Math.min(minY, n.y - s.h / 2); maxY = Math.max(maxY, n.y + s.h / 2);
    }
    for (const l of lanes) {
      minX = Math.min(minX, l.box.x); maxX = Math.max(maxX, l.box.x + l.box.w);
      minY = Math.min(minY, l.box.y - 26); maxY = Math.max(maxY, l.box.y + l.box.h);
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 800, maxY: 500 };
    return { minX, minY, maxX, maxY };
  }, [nodes, lanes]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = useCallback(() => setCamera(fitCamera(bounds, size, 28)), [bounds, size]);

  // Refit when the system changes or the container resizes, not on every poll.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { fit(); }, [fitKey, size.width, size.height, nodes.length]);

  const zoomAt = useCallback((factor: number, sx: number, sy: number) => {
    setCamera((cam) => {
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, cam.zoom * factor));
      const world = screenToWorld(cam, sx, sy);
      return { zoom, x: world.x - sx / zoom, y: world.y - sy / zoom };
    });
  }, []);

  useImperativeHandle(ref, () => ({
    fit,
    zoomBy: (factor: number) => zoomAt(factor, size.width / 2, size.height / 2),
  }), [fit, zoomAt, size]);

  // Wheel zoom needs a non-passive listener so the page does not scroll too.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - rect.left, e.clientY - rect.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  // Frames only while something is actually travelling, glowing or pulsing.
  // Otherwise a slow 1 s tick keeps "just now" labels and fading rings honest.
  const animating =
    particles.length > 0 ||
    edges.some((e) => e.lastTrafficAt && now - e.lastTrafficAt < TRAFFIC_GLOW_MS) ||
    nodes.some((n) => n.pulsedAt != null && now - n.pulsedAt < PULSE_MS);
  useEffect(() => {
    if (!animating) {
      const id = setInterval(() => setNow(Date.now()), 1_000);
      return () => clearInterval(id);
    }
    let raf = 0;
    const loop = () => { setNow(Date.now()); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [animating]);

  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as Element).closest('[data-node]')) return;
    drag.current = { x: e.clientX, y: e.clientY, cam: camera, moved: false };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    setCamera({ ...d.cam, x: d.cam.x - dx / d.cam.zoom, y: d.cam.y - dy / d.cam.zoom });
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) onSelect(null);
  };

  const transform = `scale(${camera.zoom}) translate(${-camera.x} ${-camera.y})`;
  const selectedNeighbours = useMemo(() => {
    if (!selected) return null;
    const set = new Set<string>([selected]);
    for (const e of edges) {
      if (e.from === selected) set.add(e.to);
      if (e.to === selected) set.add(e.from);
    }
    return set;
  }, [selected, edges]);

  return (
    <div
      ref={wrapRef}
      className="relative w-full touch-none select-none overflow-hidden"
      style={{ height, cursor: drag.current ? 'grabbing' : 'grab' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={() => { drag.current = null; }}
    >
      <svg className="absolute inset-0 h-full w-full" role="img" aria-label="Agent network">
        <defs>
          <pattern id="orch-grid" width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M 40 0 L 0 0 0 40" fill="none" stroke="rgba(255,255,255,0.025)" strokeWidth="1" />
          </pattern>
          <radialGradient id="orch-core" cx="35%" cy="30%" r="75%">
            <stop offset="0%" stopColor="rgb(153 246 228)" stopOpacity="0.95" />
            <stop offset="45%" stopColor="rgb(20 184 166)" stopOpacity="0.9" />
            <stop offset="100%" stopColor="rgb(4 47 46)" stopOpacity="1" />
          </radialGradient>
          {(Object.keys(EDGE_COLOR) as EdgeKind[]).map((k) => (
            <marker key={k} id={`orch-arrow-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill={EDGE_COLOR[k]} />
            </marker>
          ))}
        </defs>
        <rect width="100%" height="100%" fill="url(#orch-grid)" />

        <g transform={transform}>
          {lanes.map((lane) => (
            <g key={lane.id}>
              <rect x={lane.box.x} y={lane.box.y} width={lane.box.w} height={lane.box.h} rx={18}
                fill="rgba(255,255,255,0.012)" stroke="rgba(255,255,255,0.06)" strokeDasharray="4 6" />
              <text x={lane.box.x + 16} y={lane.box.y - 10} fill="rgba(148,163,184,0.85)" fontSize={12} fontWeight={600} letterSpacing="0.08em">
                {lane.label.toUpperCase()}
              </text>
            </g>
          ))}

          {edges.map((edge) => {
            const curve = curves.get(edge.id);
            if (!curve) return null;
            const recent = edge.lastTrafficAt != null && now - edge.lastTrafficAt < TRAFFIC_GLOW_MS;
            const glow = recent ? 1 - (now - (edge.lastTrafficAt ?? 0)) / TRAFFIC_GLOW_MS : 0;
            const focus = !selectedNeighbours || (selectedNeighbours.has(edge.from) && selectedNeighbours.has(edge.to));
            const opacity = edge.dimmed || !focus ? 0.12 : recent ? 0.55 + glow * 0.45 : 0.32;
            return (
              <g key={edge.id} data-edge={edge.id} opacity={opacity}>
                {recent && (
                  <path d={pathOf(curve)} fill="none" stroke={EDGE_COLOR[edge.kind]} strokeWidth={6} strokeOpacity={0.18 * glow} />
                )}
                <path
                  d={pathOf(curve)}
                  fill="none"
                  stroke={EDGE_COLOR[edge.kind]}
                  strokeWidth={recent ? 2 : 1.2}
                  strokeDasharray={recent ? undefined : edge.kind === 'trigger' ? '2 5' : '5 5'}
                  markerEnd={`url(#orch-arrow-${edge.kind})`}
                >
                  <title>{`${edge.label}${recent ? ' — traffic in the last 10 s' : ' — no traffic seen'}`}</title>
                </path>
              </g>
            );
          })}

          {!reduce && particles.map((p) => {
            const curve = curves.get(p.edgeId);
            const edge = edges.find((e) => e.id === p.edgeId);
            if (!curve || !edge) return null;
            const t = Math.min(1, (now - p.startedAt) / PARTICLE_MS);
            const [x, y] = pointAt(curve, p.reverse ? 1 - t : t);
            return (
              <g key={p.id} opacity={1 - t * 0.3}>
                <circle cx={x} cy={y} r={9} fill={EDGE_COLOR[edge.kind]} opacity={0.18} />
                <circle cx={x} cy={y} r={4} fill={EDGE_COLOR[edge.kind]} />
              </g>
            );
          })}

          {nodes.map((node) => (
            <NodeShape
              key={node.id}
              node={node}
              now={now}
              selected={selected === node.id}
              faded={node.dimmed || (selectedNeighbours != null && !selectedNeighbours.has(node.id))}
              onSelect={() => onSelect(selected === node.id ? null : node.id)}
            />
          ))}
        </g>
      </svg>
    </div>
  );
});

function NodeShape({ node, now, selected, faded, onSelect }: {
  node: CanvasNode; now: number; selected: boolean; faded: boolean; onSelect: () => void;
}) {
  const color = TONE_COLOR[node.tone];
  const unknown = node.tone === 'unknown';
  const pulse = node.pulsedAt != null && now - node.pulsedAt < PULSE_MS ? 1 - (now - node.pulsedAt) / PULSE_MS : 0;
  const common = {
    'data-node': node.id,
    role: 'button',
    tabIndex: 0,
    'aria-label': `${node.label}: ${node.sub}`,
    'aria-pressed': selected,
    onClick: (e: React.MouseEvent) => { e.stopPropagation(); onSelect(); },
    onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } },
    style: { cursor: 'pointer', outline: 'none' } as React.CSSProperties,
    opacity: faded ? 0.22 : 1,
  };

  if (node.kind === 'centre') {
    return (
      <g {...common} transform={`translate(${node.x} ${node.y})`}>
        <circle r={CENTRE_R + 34} fill="none" stroke="rgba(45,212,191,0.10)" strokeDasharray="2 8" />
        <circle r={CENTRE_R + 18} fill="none" stroke={color} strokeOpacity={node.live ? 0.55 : 0.18} strokeWidth={node.live ? 2 : 1} />
        {node.live && <circle r={CENTRE_R + 8} fill={color} opacity={0.08} />}
        <circle r={CENTRE_R} fill="url(#orch-core)" opacity={unknown ? 0.45 : 0.95}
          stroke={selected ? 'rgb(240 253 250)' : color} strokeWidth={selected ? 2.5 : 1.2} strokeDasharray={unknown ? '6 5' : undefined} />
        <text y={CENTRE_R + 58} textAnchor="middle" fill="rgb(226 232 240)" fontSize={15} fontWeight={600}>{node.label}</text>
        <text y={CENTRE_R + 76} textAnchor="middle" fill={color} fontSize={11} letterSpacing="0.12em">{node.sub.toUpperCase()}</text>
      </g>
    );
  }

  const { w, h } = sizeOf(node);
  const isEndpoint = node.kind === 'endpoint';
  const glyph = node.endpointKind === 'trigger' ? '▶' : node.endpointKind === 'source' ? '◆' : node.endpointKind === 'sink' ? '■' : node.endpointKind === 'service' ? '◎' : null;
  return (
    <g {...common} transform={`translate(${node.x - w / 2} ${node.y - h / 2})`}>
      {(node.live || pulse > 0) && (
        <rect x={-6} y={-6} width={w + 12} height={h + 12} rx={16} fill="none" stroke={color} strokeOpacity={node.live ? 0.5 : pulse * 0.6} strokeWidth={2} />
      )}
      <rect width={w} height={h} rx={isEndpoint ? 23 : 11}
        fill={isEndpoint ? 'rgba(15,23,42,0.85)' : 'rgba(8,12,20,0.92)'}
        stroke={selected ? 'rgb(240 253 250)' : color}
        strokeOpacity={selected ? 0.9 : unknown ? 0.45 : 0.55}
        strokeWidth={selected ? 2 : 1}
        strokeDasharray={unknown ? '5 4' : undefined} />
      {!isEndpoint && <rect x={0} y={10} width={3} height={h - 20} rx={1.5} fill={color} opacity={unknown ? 0.4 : 0.9} />}
      {isEndpoint ? (
        <text x={18} y={h / 2 + 4} fill={color} fontSize={11}>{glyph}</text>
      ) : (
        <circle cx={18} cy={20} r={4.5} fill={color} opacity={unknown ? 0.5 : 1} />
      )}
      <text x={isEndpoint ? 34 : 30} y={isEndpoint ? 20 : 24} fill="rgb(226 232 240)" fontSize={12.5} fontWeight={600}>
        {truncate(node.label, isEndpoint ? 22 : 26)}
      </text>
      <text x={isEndpoint ? 34 : 30} y={isEndpoint ? 35 : 42} fill="rgba(148,163,184,0.95)" fontSize={10.5}>
        {truncate(node.sub, isEndpoint ? 28 : 30)}
      </text>
    </g>
  );
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
