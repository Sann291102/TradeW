import { describe, expect, it } from 'vitest';
import { deriveAgentStatus, type StatusInput } from './agentStatus';
import { TOPOLOGY, resolvePeer, unplacedAgents } from './agentTopology';

const NOW = Date.parse('2026-12-11T06:30:00Z');
const base: StatusInput = {
  state: 'idle',
  lastSeen: null,
  lastRunAt: null,
  transitions24h: 0,
  cadenceMs: null,
  systemReporting: true,
  now: NOW,
};
const secondsAgo = (s: number) => new Date(NOW - s * 1000).toISOString();

describe('deriveAgentStatus', () => {
  it('calls a system that reported nothing unknown, not idle or broken', () => {
    expect(deriveAgentStatus({ ...base, systemReporting: false }).tone).toBe('unknown');
  });

  it('calls a silent agent in a reporting system inactive', () => {
    expect(deriveAgentStatus(base).tone).toBe('inactive');
  });

  it('never calls an event-driven agent overdue', () => {
    const status = deriveAgentStatus({ ...base, transitions24h: 310, lastRunAt: secondsAgo(60_000) });
    expect(status.tone).toBe('operational');
  });

  it('flags a timed agent that missed its cadence', () => {
    const status = deriveAgentStatus({ ...base, cadenceMs: 60_000, transitions24h: 900, lastRunAt: secondsAgo(400) });
    expect(status.tone).toBe('waiting');
  });

  it('keeps a timed agent on cadence green', () => {
    const status = deriveAgentStatus({ ...base, cadenceMs: 60_000, transitions24h: 900, lastSeen: secondsAgo(40) });
    expect(status.tone).toBe('operational');
    expect(status.lastActivityAt).toBe(secondsAgo(40));
  });

  it('lets a live transition outrank the polled view', () => {
    expect(deriveAgentStatus({ ...base, state: 'thinking', systemReporting: false }).tone).toBe('processing');
    expect(deriveAgentStatus({ ...base, state: 'sending' }).tone).toBe('transmitting');
    expect(deriveAgentStatus({ ...base, state: 'error' }).tone).toBe('failed');
    expect(deriveAgentStatus({ ...base, state: 'queued' }).tone).toBe('waiting');
  });

  it('takes the later of lastSeen and the last run as the latest activity', () => {
    const status = deriveAgentStatus({ ...base, transitions24h: 5, lastSeen: secondsAgo(20), lastRunAt: secondsAgo(90) });
    expect(status.lastActivityAt).toBe(secondsAgo(20));
  });
});

describe('agent topology', () => {
  it('only wires edges between placed agents or declared endpoints', () => {
    for (const [system, topo] of Object.entries(TOPOLOGY)) {
      const ids = new Set([...Object.keys(topo.agents), ...topo.endpoints.map((e) => e.id)]);
      for (const edge of topo.edges) {
        expect(ids.has(edge.from), `${system}: ${edge.from}`).toBe(true);
        expect(ids.has(edge.to), `${system}: ${edge.to}`).toBe(true);
      }
    }
  });

  it('places every agent the server roster currently names', () => {
    // Mirrors KNOWN_AGENTS in services/api/src/admin/admin.service.ts. If this
    // fails after a roster change, place the new agent in agentTopology.ts; the
    // canvas still draws an unplaced agent, but in a holding lane.
    const roster: Record<string, string[]> = {
      sentinel: [
        'orchestrator', 'market-technical', 'emotion', 'trap-safety', 'news', 'compliance-audit',
        'market-intelligence', 'strategy-intelligence', 'news-intelligence', 'options-chain-intelligence',
        'risk-intelligence', 'emotion-intelligence', 'trap-intelligence', 'historical-pattern-intelligence',
        'compliance-intelligence', 'learning-intelligence',
      ],
      autonomous: ['autonomous-setup-scanner', 'autonomous-brain', 'autonomous-position-manager'],
      'tradew-ai': ['assistant-planner'],
    };
    for (const [system, names] of Object.entries(roster)) expect(unplacedAgents(system, names)).toEqual([]);
  });

  it("resolves the brain's order-service peer to the order endpoint", () => {
    expect(resolvePeer('autonomous', 'order-service', ['autonomous-brain'])).toBe('order-service');
    expect(resolvePeer('sentinel', 'orchestrator', ['orchestrator'])).toBe('orchestrator');
    expect(resolvePeer('sentinel', 'nowhere', ['orchestrator'])).toBeNull();
  });

  it("routes a layer-A agent's default peer to the synthesis service, not the /observe orchestrator", () => {
    const roster = ['orchestrator', 'market-intelligence', 'compliance-intelligence', 'news'];
    expect(resolvePeer('sentinel', 'orchestrator', roster, 'market-intelligence')).toBe('si-synthesis');
    expect(resolvePeer('sentinel', 'orchestrator', roster, 'compliance-intelligence')).toBe('si-synthesis');
    // A layer-B engine really does hand its signals to the orchestrator.
    expect(resolvePeer('sentinel', 'orchestrator', roster, 'news')).toBe('orchestrator');
    // And every agent with a reportsTo has an edge to it, so the frame can animate.
    const topo = TOPOLOGY.sentinel;
    for (const [name, agent] of Object.entries(topo.agents)) {
      if (!agent.reportsTo) continue;
      expect(topo.edges.some((e) => e.from === name && e.to === agent.reportsTo), name).toBe(true);
    }
  });

  it('maps every run trigger to an endpoint that exists', () => {
    for (const [system, topo] of Object.entries(TOPOLOGY)) {
      const ids = new Set(topo.endpoints.map((e) => e.id));
      for (const [trigger, endpoint] of Object.entries(topo.runTriggers)) {
        expect(ids.has(endpoint), `${system}: ${trigger} -> ${endpoint}`).toBe(true);
      }
    }
  });
});
