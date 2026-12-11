/**
 * How the agents in each system are wired together, as read from the code.
 *
 * ## This is NOT an agent registry
 *
 * The node list is the server's roster (`GET /admin/agents/states`, which
 * returns `KNOWN_AGENTS` from `services/api/src/admin/admin.service.ts`). This
 * file adds only what the roster cannot know: where each agent sits, what
 * triggers it, what it reads and writes, and which agent hands work to which.
 * An agent listed here but absent from the roster is not drawn. An agent in
 * the roster but missing here is still drawn, in the "unplaced" lane, so a new
 * agent can never go unseen because someone forgot this file.
 *
 * ## Every edge is code-derived, and labelled as such
 *
 * An edge here says "the code passes data along this path". It does NOT say a
 * message is moving now. The canvas draws edges dim and still, and animates one
 * only when a real SSE frame names both ends (`agent` → `peer`). Each edge
 * carries the file it was read from so the claim can be checked.
 *
 * ## Endpoints are services, not agents
 *
 * Triggers, sources, services and sinks (the market-data bridge, the paper
 * evaluate loop, the order service) are drawn so the flow reads end to end. Each names
 * the existing admin read that reports its health, or `null` when no read
 * exists. The canvas then says "not instrumented" rather than guessing.
 *
 * Verified against the source on 2026-12-11.
 */

export type EdgeKind = 'data' | 'trigger' | 'report' | 'veto' | 'order';

/** Which existing admin read reports an endpoint's health. */
export type EndpointHealthSource =
  | 'lab:sentinel'
  | 'lab:market-data'
  | 'lab:database'
  | 'feed'
  | 'execution-loop'
  | 'runs'
  | null;

export interface TopologyAgent {
  /** Lane id (see `lanes`). */
  lane: string;
  x: number;
  y: number;
  /** Repo-relative source file of the unit that does the work. */
  source: string;
  /** What starts it, in plain words. */
  trigger: string;
  /**
   * Expected interval between runs, in ms, when the agent runs on a timer.
   * `null` means event-driven: it runs only when something upstream asks, so
   * a long quiet spell is not by itself a fault, and the UI must never call
   * it stale.
   */
  cadenceMs: number | null;
  consumes: string[];
  produces: string[];
  /** Tables it persists to, if any. An empty list is a real finding. */
  storesIn: string[];
  /**
   * The node its telemetry peer "orchestrator" really means. ai-core's
   * `trackAgent` defaults `peer` to 'orchestrator', but the layer-A agents
   * hand their verdicts to SentinelIntelligenceService, not to the
   * /observe orchestrator, so their frames are routed to this node instead.
   */
  reportsTo?: string;
}

export interface TopologyEndpoint {
  id: string;
  label: string;
  kind: 'trigger' | 'source' | 'sink' | 'service';
  x: number;
  y: number;
  description: string;
  health: EndpointHealthSource;
  /**
   * Telemetry names that refer to this endpoint. The autonomous brain reports
   * `peer: 'order-service'`, so a frame with that peer animates the edge into
   * this node.
   */
  aliases?: string[];
}

export interface TopologyEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  label: string;
  /** File the relationship was read from. */
  evidence: string;
}

export interface TopologyLane {
  id: string;
  label: string;
  description: string;
  /** World-space rectangle the lane is drawn in. */
  box: { x: number; y: number; w: number; h: number };
}

export interface SystemTopology {
  /** Roster name of the hub, or null for a system without one. */
  centre: string | null;
  lanes: TopologyLane[];
  agents: Record<string, TopologyAgent>;
  endpoints: TopologyEndpoint[];
  edges: TopologyEdge[];
  /** Maps `AgentRun.trigger` to the endpoint that fires it. */
  runTriggers: Record<string, string>;
  /**
   * Shown when every agent in the system reported nothing for 24 h. It names
   * the cause found in the code, and it only appears while the data still
   * agrees with it: once a single transition arrives, it hides.
   */
  silentCause?: string;
}

const ORCH = 'services/sentinel/src/orchestrator/sentinel-orchestrator.service.ts';
const SI = 'services/sentinel/src/sentinel-intelligence/sentinel-intelligence.service.ts';
const REGISTRY = 'services/sentinel/src/sentinel-intelligence/agents/agent-registry.service.ts';
const WATCH = 'services/sentinel/src/sentinel-intelligence/watch/market-watch.service.ts';
const EVAL = 'services/sentinel/src/execution/execution-evaluation.service.ts';
const BRAIN = 'services/api/src/autonomous/brain-observer.service.ts';

/** The node every layer-A agent hands its verdict to. */
const SI_HUB = 'si-synthesis';

/** Layer-A agent ids, in grid order. compliance-intelligence is last: it reads the others and can veto. */
const LAYER_A: Array<[string, string]> = [
  ['market-intelligence', 'market-intelligence.agent.ts'],
  ['strategy-intelligence', 'strategy-intelligence.agent.ts'],
  ['options-chain-intelligence', 'options-chain-intelligence.agent.ts'],
  ['news-intelligence', 'news-intelligence.agent.ts'],
  ['risk-intelligence', 'risk-intelligence.agent.ts'],
  ['emotion-intelligence', 'emotion-intelligence.agent.ts'],
  ['trap-intelligence', 'trap-intelligence.agent.ts'],
  ['historical-pattern-intelligence', 'historical-pattern-intelligence.agent.ts'],
  ['learning-intelligence', 'learning-intelligence.agent.ts'],
];

const LAYER_A_TRIGGER =
  "One layer-A run: a market-watch sweep (every 60 s, run trigger 'watch', only once the corpus is indexed) or POST /intelligence/reason (run trigger 'reason')";

function layerAPosition(i: number): { x: number; y: number } {
  return { x: 300 + (i % 5) * 215, y: 650 + Math.floor(i / 5) * 80 };
}

function layerAAgents(): Record<string, TopologyAgent> {
  const out: Record<string, TopologyAgent> = {};
  LAYER_A.forEach(([name, file], i) => {
    out[name] = {
      lane: 'layer-a',
      ...layerAPosition(i),
      source: `services/sentinel/src/sentinel-intelligence/agents/${file}`,
      trigger: LAYER_A_TRIGGER,
      cadenceMs: null,
      consumes: ['AgentContext (one shared snapshot per run, built by SentinelIntelligenceService)'],
      produces: ['AgentVerdict with citations'],
      storesIn: [],
      reportsTo: SI_HUB,
    };
  });
  return out;
}

const SENTINEL: SystemTopology = {
  centre: 'orchestrator',
  lanes: [
    {
      id: 'layer-b',
      label: 'Layer B · /observe engines',
      description: "Deterministic signal engines run by SentinelOrchestratorService.observeInternal on every paper-evaluate tick and every POST /observe. Both record run trigger 'observe'.",
      box: { x: 185, y: 30, w: 760, h: 230 },
    },
    {
      id: 'layer-a',
      label: 'Layer A · SentinelIntelligence agents',
      description: 'Ten deterministic reasoners run by AgentRegistryService.run, in parallel over one AgentContext, then one round of deliberation. SentinelIntelligenceService composes their verdicts.',
      box: { x: 185, y: 600, w: 1100, h: 185 },
    },
  ],
  agents: {
    'market-technical': {
      lane: 'layer-b', x: 300, y: 150,
      source: 'services/sentinel/src/intelligence/market-intelligence.service.ts',
      trigger: 'Each layer-B pass: the paper evaluate loop (every 30 s) and each POST /observe',
      cadenceMs: null,
      consumes: ['Candles and option chain from the market-data bridge'],
      produces: ['MarketSnapshot', 'technical signals (EMA, RSI, VWAP, CPR, OI, IV, breadth)'],
      storesIn: ['SentinelObservation (triggered signals, via the orchestrator)'],
    },
    emotion: {
      lane: 'layer-b', x: 540, y: 80,
      source: 'services/sentinel/src/intelligence/emotion-intelligence.service.ts',
      trigger: "Each layer-B pass. It reads the caller's trades, not the snapshot, so it has signals only when the call names a trader with trades",
      cadenceMs: null,
      consumes: ["The trader's recent trades"],
      produces: ['behavioural signals'],
      storesIn: ['SentinelObservation (triggered signals, via the orchestrator)'],
    },
    'trap-safety': {
      lane: 'layer-b', x: 540, y: 150,
      source: 'services/sentinel/src/intelligence/trap-intelligence.service.ts',
      trigger: 'Each layer-B pass',
      cadenceMs: null,
      consumes: ['MarketSnapshot', "The trader's recent trades"],
      produces: ['trap signals (sweeps, false breakouts, expiry traps)'],
      storesIn: ['SentinelObservation (triggered signals, via the orchestrator)'],
    },
    news: {
      lane: 'layer-b', x: 540, y: 220,
      source: 'services/sentinel/src/intelligence/news-intelligence.service.ts',
      trigger: 'Each layer-B pass',
      cadenceMs: null,
      consumes: ['The symbol only; it scans the newswire provider for it'],
      produces: ['news-driven volatility signals'],
      storesIn: ['SentinelObservation (triggered signals, via the orchestrator)'],
    },
    'compliance-audit': {
      lane: 'layer-b', x: 820, y: 150,
      source: 'services/sentinel/src/compliance/compliance.service.ts',
      trigger: 'Inside each layer-B pass, after the engines',
      cadenceMs: null,
      consumes: ['Triggered signals from every layer-B engine'],
      produces: ['SEBI category per observation'],
      storesIn: ['SentinelObservation'],
    },
    orchestrator: {
      lane: 'centre', x: 680, y: 350,
      source: ORCH,
      trigger: 'Each layer-B pass: the paper evaluate loop (every 30 s) and each POST /observe',
      cadenceMs: null,
      consumes: [
        'Signals from the layer-B engines, plus behaviour and risk signals from units outside the roster',
        'Compliance labels on the triggered ones',
        'The cached layer-A run for the symbol (latestRun), as corroboration only, never a gate',
      ],
      produces: ['One synthesised, gated message', 'Execution verdict for the evaluate loop'],
      storesIn: ['SentinelObservation (via ComplianceService.record)', 'MemoryRecord (pattern occurrences)'],
    },
    ...layerAAgents(),
    'compliance-intelligence': {
      lane: 'layer-a',
      ...layerAPosition(LAYER_A.length),
      source: 'services/sentinel/src/sentinel-intelligence/agents/compliance-intelligence.agent.ts',
      trigger: 'Same run as the other layer-A agents',
      cadenceMs: null,
      consumes: ["Every other agent's verdict"],
      produces: ['Directive-language audit; can veto the whole run'],
      storesIn: [],
      reportsTo: SI_HUB,
    },
  },
  endpoints: [
    {
      id: 'evaluate-loop', label: 'Evaluate · /observe', kind: 'trigger', x: 70, y: 80,
      description:
        "Two callers start layer B and both record run trigger 'observe': the services/api paper-execution scheduler, which calls Sentinel POST /execution/evaluate every 30 s, and POST /observe from the web app. The health shown is the scheduler's.",
      health: 'execution-loop',
    },
    {
      id: 'market-feed', label: 'Market-data bridge', kind: 'source', x: 70, y: 220,
      description: 'services/market-data (Dhan). Sentinel reads candles and the option chain from it.',
      health: 'lab:market-data',
    },
    {
      id: 'market-watch', label: 'Market watch sweep', kind: 'trigger', x: 70, y: 600,
      description:
        "MarketWatchService inside services/sentinel, every 60 s. Hands each watched symbol to SentinelIntelligenceService for a background layer-A run (run trigger 'watch'). It writes no heartbeat, so its health cannot be read here.",
      health: null,
    },
    {
      id: 'reason-route', label: '/intelligence/reason', kind: 'trigger', x: 70, y: 720,
      description: "On-demand layer-A run from the web app (run trigger 'reason').",
      health: null,
    },
    {
      id: SI_HUB, label: 'Intelligence synthesis', kind: 'service', x: 900, y: 525,
      description:
        'SentinelIntelligenceService. Builds one AgentContext, runs the layer-A agents through AgentRegistryService, composes their verdicts and caches the latest run per symbol. The orchestrator reads that cache. Layer-A agents report to telemetry peer "orchestrator", which means this service.',
      health: null,
    },
    {
      id: 'observation-store', label: 'Observation memory', kind: 'sink', x: 1130, y: 300,
      description: 'SentinelObservation and MemoryRecord (pattern occurrences). The admin API exposes no read of this store, so its health is not shown.',
      health: null,
    },
  ],
  edges: [
    { from: 'evaluate-loop', to: 'market-technical', kind: 'trigger', label: 'POST /execution/evaluate or /observe → observeInternal', evidence: EVAL },
    { from: 'market-feed', to: 'market-technical', kind: 'data', label: 'candles, option chain', evidence: 'services/sentinel/src/intelligence/market-intelligence.service.ts' },
    { from: 'market-technical', to: 'trap-safety', kind: 'data', label: 'snapshot', evidence: ORCH },
    { from: 'market-technical', to: 'orchestrator', kind: 'report', label: 'signals (peer: orchestrator)', evidence: ORCH },
    { from: 'emotion', to: 'orchestrator', kind: 'report', label: 'signals (peer: orchestrator)', evidence: ORCH },
    { from: 'trap-safety', to: 'orchestrator', kind: 'report', label: 'signals (peer: orchestrator)', evidence: ORCH },
    { from: 'news', to: 'orchestrator', kind: 'report', label: 'signals (peer: orchestrator)', evidence: ORCH },
    { from: 'compliance-audit', to: 'orchestrator', kind: 'report', label: 'labels attached (peer: orchestrator)', evidence: ORCH },
    { from: 'compliance-audit', to: 'observation-store', kind: 'data', label: 'ComplianceService.record', evidence: 'services/sentinel/src/compliance/compliance.service.ts' },
    { from: 'orchestrator', to: 'observation-store', kind: 'data', label: 'pattern occurrences (recordOccurrence)', evidence: ORCH },
    { from: 'orchestrator', to: 'evaluate-loop', kind: 'report', label: 'execution verdict', evidence: EVAL },
    { from: 'market-feed', to: 'market-watch', kind: 'data', label: 'snapshot per watched symbol', evidence: WATCH },
    { from: 'market-watch', to: SI_HUB, kind: 'trigger', label: 'sweep → reasonInBackground', evidence: SI },
    { from: 'reason-route', to: SI_HUB, kind: 'trigger', label: 'reason()', evidence: 'services/sentinel/src/sentinel-intelligence/sentinel-intelligence.controller.ts' },
    { from: 'observation-store', to: SI_HUB, kind: 'data', label: 'base rates (baseRateFor)', evidence: SI },
    { from: SI_HUB, to: 'orchestrator', kind: 'data', label: 'cached run (latestRun), corroboration only', evidence: ORCH },
    ...LAYER_A.map(([name]): TopologyEdge => ({
      from: name, to: SI_HUB, kind: 'report', label: 'verdict (peer: orchestrator)', evidence: REGISTRY,
    })),
    { from: 'compliance-intelligence', to: SI_HUB, kind: 'veto', label: 'can veto the run', evidence: REGISTRY },
  ],
  runTriggers: { observe: 'evaluate-loop', watch: 'market-watch', reason: 'reason-route' },
  silentCause:
    'services/sentinel installs no telemetry sink, so every transition its agents emit is dropped before it reaches AgentActivity. ' +
    'Their work can still be real (layer B writes SentinelObservation rows), but this view cannot see it until Sentinel reports telemetry to services/api.',
};

const AUTONOMOUS: SystemTopology = {
  centre: null,
  lanes: [
    {
      id: 'pass',
      label: 'One observer pass · every 60 s',
      description: 'BrainObserverService.observeTick: positions first, then the scan, then the brain for any accepted candidate. One AgentRun per pass.',
      box: { x: 250, y: 70, w: 620, h: 500 },
    },
  ],
  agents: {
    'autonomous-position-manager': {
      lane: 'pass', x: 400, y: 170,
      source: BRAIN,
      trigger: 'Every observer pass (60 s), before the scan',
      cadenceMs: 60_000,
      consumes: ['Open AutonomousTrade positions', 'live prices'],
      produces: ['stop advances, trails, exits'],
      storesIn: ['AutonomousTrade', 'Order'],
    },
    'autonomous-setup-scanner': {
      lane: 'pass', x: 400, y: 420,
      source: BRAIN,
      trigger: 'Every observer pass (60 s), after positions',
      cadenceMs: 60_000,
      consumes: ['15m structure for each watched index'],
      produces: ['AutonomousScan rows', 'AutonomousCandidate rows'],
      storesIn: ['AutonomousScan', 'AutonomousCandidate'],
    },
    'autonomous-brain': {
      lane: 'pass', x: 720, y: 420,
      source: BRAIN,
      trigger: 'Only when the scanner accepts a candidate. Event-driven: long quiet spells are normal.',
      cadenceMs: null,
      consumes: ['Accepted AutonomousCandidate'],
      produces: ['Execution gate checks', 'a PAPER order'],
      storesIn: ['AutonomousCandidate (execution checks)', 'AutonomousTrade', 'Order'],
    },
  },
  endpoints: [
    {
      id: 'observer-loop', label: 'Observer loop', kind: 'trigger', x: 80, y: 300,
      description: 'services/api BrainObserverService. Ticks every 60 s while it holds the autonomous-observe lease; health comes from its AgentRun rows.',
      health: 'runs',
    },
    {
      id: 'market-feed', label: 'Market-data bridge', kind: 'source', x: 80, y: 500,
      description: 'Live prices and candles for the scan and for managing positions.',
      health: 'feed',
    },
    {
      id: 'order-service', label: 'Paper order service', kind: 'sink', x: 1010, y: 300,
      description: 'The simulated OMS. Every order is PAPER; nothing here reaches a broker.',
      health: null,
      aliases: ['order-service'],
    },
  ],
  edges: [
    { from: 'observer-loop', to: 'autonomous-position-manager', kind: 'trigger', label: 'pass starts: positions first', evidence: BRAIN },
    { from: 'observer-loop', to: 'autonomous-setup-scanner', kind: 'trigger', label: 'then the scan', evidence: BRAIN },
    { from: 'market-feed', to: 'autonomous-setup-scanner', kind: 'data', label: 'candles', evidence: BRAIN },
    { from: 'market-feed', to: 'autonomous-position-manager', kind: 'data', label: 'prices', evidence: BRAIN },
    { from: 'autonomous-setup-scanner', to: 'autonomous-brain', kind: 'data', label: 'accepted candidate', evidence: BRAIN },
    { from: 'autonomous-brain', to: 'order-service', kind: 'order', label: 'PAPER entry (peer: order-service)', evidence: BRAIN },
    { from: 'autonomous-position-manager', to: 'order-service', kind: 'order', label: 'PAPER exit', evidence: 'services/api/src/autonomous' },
  ],
  runTriggers: { observe: 'observer-loop' },
};

const TRADEW_AI: SystemTopology = {
  centre: null,
  lanes: [],
  agents: {
    'assistant-planner': {
      lane: 'none', x: 420, y: 260,
      source: 'services/tradew-ai/src',
      trigger: 'POST /assistant/interpret, on demand',
      cadenceMs: null,
      consumes: ['Utterance', 'workspace context'],
      produces: ['Validated navigation plan'],
      storesIn: [],
    },
  },
  endpoints: [
    {
      id: 'assistant-route', label: 'POST /assistant/interpret', kind: 'trigger', x: 100, y: 260,
      description: 'The one live route of services/tradew-ai.', health: null,
    },
  ],
  edges: [
    { from: 'assistant-route', to: 'assistant-planner', kind: 'trigger', label: 'request', evidence: 'services/tradew-ai/src' },
  ],
  runTriggers: {},
  silentCause: 'services/tradew-ai installs no telemetry sink, so this node cannot show activity, nor can its LLM calls appear in the AI call log.',
};

export const TOPOLOGY: Record<string, SystemTopology> = {
  sentinel: SENTINEL,
  autonomous: AUTONOMOUS,
  'tradew-ai': TRADEW_AI,
};

/** Agent names the roster returned that this file has no placement for. */
export function unplacedAgents(system: string, rosterNames: string[]): string[] {
  const topo = TOPOLOGY[system];
  return rosterNames.filter((n) => !topo?.agents[n]);
}

/** ai-core's `trackAgent` reports this peer when the caller names none. */
const DEFAULT_PEER = 'orchestrator';

/**
 * Resolve a telemetry `peer` to a node id on the canvas, or null. `agent` is
 * the frame's sender: an agent whose `reportsTo` is set has its default peer
 * routed there, because that is where its output really goes.
 */
export function resolvePeer(
  system: string,
  peer: string | undefined | null,
  rosterNames: string[],
  agent?: string,
): string | null {
  if (!peer) return null;
  const topo = TOPOLOGY[system];
  const reportsTo = agent ? topo?.agents[agent]?.reportsTo : undefined;
  if (reportsTo && peer === DEFAULT_PEER) return reportsTo;
  if (rosterNames.includes(peer)) return peer;
  const endpoint = topo?.endpoints.find((e) => e.id === peer || e.aliases?.includes(peer));
  return endpoint?.id ?? null;
}
