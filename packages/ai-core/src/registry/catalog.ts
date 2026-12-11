/**
 * The component registry — every agent, intelligence engine, orchestrator,
 * worker and data provider that exists in the TradeW code, and where it runs.
 *
 * ## What this file is, and what it is not
 *
 * It is the IDENTITY of each component: what it is called, what it is for,
 * what it reads and writes, how often it is supposed to run, and which
 * telemetry it emits. It is read from the code and pinned to it by
 * `services/api/src/registry/registry-catalog.spec.ts`, which fails when a
 * source file listed here disappears, when a lease-guarded loop exists that
 * is not listed, or when an agent emits telemetry under a name not listed.
 *
 * It is NOT a status. Nothing in this file says a component is running. The
 * runtime status is computed by the API from measurements only — heartbeats
 * the component sent after doing its work, agent runs and transitions it
 * persisted, lease renewals, probe answers — and a component with no
 * measurement is reported as "not reporting", never as idle or healthy.
 *
 * Plain data, no imports: `services/sentinel`, `services/tradew-ai` and the
 * admin portal read the same ids, and `services/sentinel-py` (Python) uses the
 * id strings verbatim.
 */

export type ProcessId =
  | 'api'
  | 'sentinel'
  | 'sentinel-py'
  | 'tradew-ai'
  | 'live-feed'
  | 'market-data-ingestor'
  | 'company-data'
  | 'postgres'
  | 'web'
  | 'admin';

export type ComponentKind =
  | 'ai-agent'
  | 'deterministic-agent'
  | 'intelligence-engine'
  | 'strategy-module'
  | 'orchestrator'
  | 'perceptor'
  | 'background-worker'
  | 'data-provider'
  | 'service';

/** Which of the three command-center layers a component belongs to. */
export type ComponentLayer = 'infrastructure' | 'intelligence' | 'decision';

export interface ComponentGate {
  /** Environment variable that switches the component. */
  env: string;
  /** `true` → on only when the variable is exactly 'true'. `false` → on unless it is 'false'. */
  defaultOn: boolean;
  /**
   * For a switch that is not a boolean (TRADER_CEO_MODE = off | shadow |
   * active). When set, an UNSET variable means `defaultOn`; a set one is on
   * exactly when it is one of `onValues`, or not one of `offValues`.
   */
  onValues?: string[];
  offValues?: string[];
}

export interface ComponentSpec {
  id: string;
  name: string;
  kind: ComponentKind;
  layer: ComponentLayer;
  process: ProcessId;
  responsibilities: string[];
  /** Repo-relative file of the unit that does the work. Checked by a test. */
  source: string;
  /** What starts it, in plain words. */
  trigger: string;
  /** Expected interval between units of work, ms. `null` = runs on request only. */
  cadenceMs: number | null;
  inputs: string[];
  outputs: string[];
  /** Tables it writes. An empty list is a real finding, not an omission. */
  storesIn: string[];
  /** Market feeds it consumes directly. */
  marketData: Array<'dhan' | 'binance' | 'twelvedata' | 'postgres-candles' | 'postgres-quotes' | 'news'>;
  /** Does it analyse market conditions (as opposed to moving data or money)? */
  analysesMarket: boolean;
  /** The finding it produces, in one phrase, or null if it produces none. */
  findings: string | null;
  /** How its findings reach a trading decision today, or null if they do not. */
  decisionPath: string | null;
  gate?: ComponentGate;
  telemetry: {
    /** `AgentRun.system` / `AgentActivity.system` it writes under. */
    system?: string;
    /** `AgentActivity.agent` name it writes under. */
    agent?: string;
    /** `AgentRun.trigger` values that are this component's runs (within `system`). */
    runTriggers?: string[];
    /** It emits `emitHeartbeat(id)` at the end of each unit of work. */
    heartbeat?: boolean;
    /** `JobLease.name` it holds while it runs. Proves the process holds the job, not that work happened. */
    leaseJob?: string;
    /** `PerceptorState.perceptorId`, for cognition perceptors. */
    perceptorId?: string;
    /** It is observed from outside by the API's service probe. */
    probed?: boolean;
  };
  /** Parent component, for agents that only run inside another component's run. */
  parent?: string;
}

export interface ProcessSpec {
  id: ProcessId;
  name: string;
  /** Env var holding its port, and the local default. */
  portEnv: string | null;
  defaultPort: number | null;
  /** Path the API probes, or null when it has no probe. */
  healthPath: string | null;
  /** URL env var the API uses to reach it. */
  urlEnv: string | null;
  /** How the owner's local stack starts it. */
  startedBy: 'start:all' | 'manual' | 'docker';
  description: string;
}

export const PROCESSES: ProcessSpec[] = [
  { id: 'api', name: 'API backend', portEnv: 'API_PORT', defaultPort: 4000, healthPath: '/health', urlEnv: null, startedBy: 'start:all', description: 'NestJS API: OMS, Path A + Path B execution, telemetry sink, admin reads.' },
  { id: 'sentinel', name: 'Sentinel', portEnv: 'SENTINEL_PORT', defaultPort: 4010, healthPath: '/health', urlEnv: 'SENTINEL_SERVICE_URL', startedBy: 'start:all', description: 'Layer B observe engines, Layer A 10-agent desk, execution evaluation, neural brain.' },
  { id: 'sentinel-py', name: 'Sentinel Python', portEnv: 'SENTINEL_PY_PORT', defaultPort: 4011, healthPath: '/health', urlEnv: 'SENTINEL_PY_SERVICE_URL', startedBy: 'start:all', description: 'Natural-language strategy parser and the 15 s watch poller.' },
  { id: 'tradew-ai', name: 'TradeW AI assistant', portEnv: 'TRADEW_AI_PORT', defaultPort: 4020, healthPath: '/health', urlEnv: 'TRADEW_AI_SERVICE_URL', startedBy: 'start:all', description: 'LLM planner that turns an utterance into workspace actions.' },
  { id: 'live-feed', name: 'Dhan live-feed bridge', portEnv: 'DHAN_LIVE_PORT', defaultPort: 4600, healthPath: '/health', urlEnv: 'DHAN_LIVE_URL', startedBy: 'start:all', description: 'Dhan WebSocket + REST bridge: quotes, candles, option chains.' },
  { id: 'market-data-ingestor', name: 'Market-data ingestor', portEnv: 'MARKET_DATA_PORT', defaultPort: 4021, healthPath: '/health', urlEnv: 'MARKET_DATA_URL', startedBy: 'manual', description: 'NestJS ingestor that writes Quote ticks and syncs the instrument universe.' },
  { id: 'company-data', name: 'Company-data worker', portEnv: 'COMPANY_DATA_PORT', defaultPort: 4030, healthPath: '/health', urlEnv: 'COMPANY_DATA_URL', startedBy: 'manual', description: 'NSE filings ingestion into Company / FinancialStatement.' },
  { id: 'postgres', name: 'PostgreSQL', portEnv: null, defaultPort: 5432, healthPath: null, urlEnv: 'DATABASE_URL', startedBy: 'docker', description: 'Primary database (pgvector).' },
  { id: 'web', name: 'Web app', portEnv: null, defaultPort: 3000, healthPath: '/', urlEnv: 'FRONTEND_URL', startedBy: 'start:all', description: 'Trader-facing Next.js app.' },
  { id: 'admin', name: 'Admin portal', portEnv: null, defaultPort: 3001, healthPath: '/login', urlEnv: 'ADMIN_URL', startedBy: 'start:all', description: 'Operator console (probed on its public login page; it has no /health).' },
];

const SO = 'services/sentinel/src/orchestrator/sentinel-orchestrator.service.ts';
const SI = 'services/sentinel/src/sentinel-intelligence/sentinel-intelligence.service.ts';
const SIA = 'services/sentinel/src/sentinel-intelligence/agents/';
const AUTO = 'services/api/src/autonomous/';
const PAPER = 'services/api/src/paper-execution/';

/** Layer A agents share their shape; only the id, name and duty differ. */
function layerA(agent: string, name: string, responsibility: string, extra: Partial<ComponentSpec> = {}): ComponentSpec {
  return {
    id: `sentinel.si.${agent}`,
    name,
    kind: 'deterministic-agent',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: [responsibility],
    source: `${SIA}${agent}.agent.ts`,
    trigger: 'Each Layer A run (POST /intelligence/reason, or the market-watch sweep)',
    cadenceMs: null,
    inputs: ['SharedMarketState'],
    outputs: ['AgentVerdict (stance, confidence 0..1, citations)'],
    storesIn: [],
    marketData: [],
    analysesMarket: true,
    findings: 'verdict with stance, confidence and cited evidence',
    decisionPath: 'Layer A run → cached latestRun → Sentinel Layer B corroboration (soft) and the Trader CEO Layer A finding',
    telemetry: { system: 'sentinel', agent },
    parent: 'sentinel.intelligence-desk',
    ...extra,
  };
}

/** Layer B engines tracked by the /observe orchestrator under `trackAgent`. */
function layerB(agent: string, name: string, responsibility: string, source: string, extra: Partial<ComponentSpec> = {}): ComponentSpec {
  return {
    id: `sentinel.engine.${agent}`,
    name,
    kind: 'intelligence-engine',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: [responsibility],
    source,
    trigger: 'Each /observe or /execution/evaluate pass',
    cadenceMs: null,
    inputs: ['MarketSnapshot', 'recent trades'],
    outputs: ['Signal[]'],
    storesIn: [],
    marketData: [],
    analysesMarket: true,
    findings: 'signals with corroboration',
    decisionPath: 'Signals → Sentinel orchestrator confidence → ExecutionEvaluation verdict → Path A + Trader CEO Layer B finding',
    telemetry: { system: 'sentinel', agent },
    parent: 'sentinel.orchestrator',
    ...extra,
  };
}

function perceptor(perceptorId: string, name: string, watches: string): ComponentSpec {
  return {
    id: `api.perceptor.${perceptorId}`,
    name,
    kind: 'perceptor',
    layer: 'intelligence',
    process: 'api',
    responsibilities: [`Senses ${watches} for the cognition network`],
    source: 'services/api/src/cognition/cognition.service.ts',
    trigger: 'Each cognition pass',
    cadenceMs: 5 * 60_000,
    inputs: [watches],
    outputs: ['Percept'],
    storesIn: ['Percept', 'PerceptorState'],
    marketData: [],
    analysesMarket: perceptorId.startsWith('market.'),
    findings: 'percept (a scored deviation)',
    decisionPath: null,
    gate: { env: 'COGNITION_ENABLED', defaultOn: false },
    telemetry: { perceptorId },
    parent: 'api.cognition-network',
  };
}

export const COMPONENTS: ComponentSpec[] = [
  // ───────────────────────── services/api — decision & execution ─────────────────────────
  {
    id: 'api.autonomous-observer',
    name: 'Autonomous observer loop (Path B)',
    kind: 'orchestrator',
    layer: 'decision',
    process: 'api',
    responsibilities: ['Runs one pass per minute: manage open Path B positions first, then scan, journal and (when armed) execute'],
    source: `${AUTO}brain-observer.service.ts`,
    trigger: '60 s timer under lease autonomous-observe',
    cadenceMs: 60_000,
    inputs: ['scan results', 'open AutonomousTrade rows'],
    outputs: ['AgentRun (system autonomous)', 'AutonomousScan', 'AutonomousCandidate'],
    storesIn: ['AutonomousScan', 'AutonomousCandidate', 'AgentRun', 'AgentActivity'],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: 'Hands accepted candidates to the Trader CEO and, when armed, to autonomous execution',
    gate: { env: 'AUTONOMOUS_OBSERVER_ENABLED', defaultOn: false },
    telemetry: { system: 'autonomous', runTriggers: ['observe'], heartbeat: true, leaseJob: 'autonomous-observe' },
  },
  {
    id: 'api.autonomous-setup-scanner',
    name: 'Setup scanner (StrategyCore)',
    kind: 'strategy-module',
    layer: 'intelligence',
    process: 'api',
    responsibilities: ['Scans every watched instrument for a named StrategyCore setup confirming on 15m structure'],
    source: `${AUTO}setup-scanner.service.ts`,
    trigger: 'Each observer pass',
    cadenceMs: 60_000,
    inputs: ['15m candles (Dhan bridge for India/MCX, Binance for crypto)'],
    outputs: ['ScanResult with accepted / rejected candidates and reasons'],
    storesIn: ['AutonomousScan', 'AutonomousCandidate'],
    marketData: ['dhan', 'binance'],
    analysesMarket: true,
    findings: 'setup candidates with entry, stop, target and rejection reasons',
    decisionPath: 'Accepted candidate → Trader CEO StrategyCore finding → (armed) autonomous execution',
    gate: { env: 'AUTONOMOUS_OBSERVER_ENABLED', defaultOn: false },
    telemetry: { system: 'autonomous', agent: 'autonomous-setup-scanner' },
    parent: 'api.autonomous-observer',
  },
  {
    id: 'api.autonomous-brain',
    name: 'Autonomous execution (Path B entries)',
    kind: 'orchestrator',
    layer: 'decision',
    process: 'api',
    responsibilities: ['Runs the execution gates on an accepted candidate and places the PAPER entry order'],
    source: `${AUTO}autonomous-execution.service.ts`,
    trigger: 'Accepted candidate in an observer pass, only when AUTONOMOUS_ENGINE_ENABLED=true',
    cadenceMs: null,
    inputs: ['AutonomousCandidate', 'halt state', 'account authorization', 'live price'],
    outputs: ['AutonomousTrade', 'PAPER Order'],
    storesIn: ['AutonomousTrade', 'Order', 'AuditEvent'],
    marketData: ['dhan'],
    analysesMarket: false,
    findings: null,
    decisionPath: 'Places the PAPER order through OrderService',
    gate: { env: 'AUTONOMOUS_ENGINE_ENABLED', defaultOn: false },
    telemetry: { system: 'autonomous', agent: 'autonomous-brain' },
    parent: 'api.autonomous-observer',
  },
  {
    id: 'api.trader-ceo',
    name: 'Trader CEO',
    kind: 'orchestrator',
    layer: 'decision',
    process: 'api',
    responsibilities: [
      'Consolidates StrategyCore, Sentinel Layer A, Sentinel Layer B, historical memory and calibration into one verdict per opportunity',
      'Resolves their conflicts (a confident opposing or risk-raising finding vetoes) and records why',
      'In active mode withholds a Path B entry whose verdict is not TRADE; never originates an order, never touches exits',
    ],
    source: 'services/api/src/trader-ceo/trader-ceo.service.ts',
    trigger: 'Each observer pass with an accepted, journalled candidate (once per candidate); each Path A intent (shadow record)',
    cadenceMs: null,
    inputs: ['AutonomousCandidate (StrategyCore)', 'ExecutionEvaluationLog (Layer B)', 'Sentinel GET /intelligence/latest (Layer A, cache read)', 'AutonomousOutcome (historical memory)', 'StrategyCalibration', 'ExecutionControl (halt)'],
    outputs: ['TraderCeoDecision: TRADE | WAIT | REJECT | HALTED with every contributor finding'],
    storesIn: ['TraderCeoDecision'],
    marketData: [],
    analysesMarket: false,
    findings: 'one verdict per opportunity, with contributors, conflicts and risk',
    decisionPath: 'shadow (default): recorded only; active: a non-TRADE verdict withholds the Path B entry before the execution gates',
    gate: { env: 'TRADER_CEO_MODE', defaultOn: true, offValues: ['off'] },
    telemetry: { system: 'autonomous', agent: 'trader-ceo', heartbeat: true },
    parent: 'api.autonomous-observer',
  },
  {
    id: 'api.autonomous-position-manager',
    name: 'Autonomous position manager (Path B exits)',
    kind: 'background-worker',
    layer: 'decision',
    process: 'api',
    responsibilities: ['Advances stops, trails, squares off and exits open Path B trades; recovers PENDING claims'],
    source: `${AUTO}autonomous-position-manager.service.ts`,
    trigger: 'Start of every observer pass',
    cadenceMs: 60_000,
    inputs: ['open AutonomousTrade', 'live contract price'],
    outputs: ['exit Orders', 'AutonomousTrade updates', 'AuditEvent'],
    storesIn: ['AutonomousTrade', 'Order', 'AuditEvent'],
    marketData: ['dhan'],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    gate: { env: 'AUTONOMOUS_OBSERVER_ENABLED', defaultOn: false },
    telemetry: { system: 'autonomous', agent: 'autonomous-position-manager' },
    parent: 'api.autonomous-observer',
  },
  {
    id: 'api.autonomous-outcome-resolver',
    name: 'Counterfactual outcome resolver',
    kind: 'background-worker',
    layer: 'decision',
    process: 'api',
    responsibilities: ['Resolves what each candidate (taken or not) would have done: target, stop or expiry'],
    source: `${AUTO}outcome-resolver.service.ts`,
    trigger: '5 min timer under lease autonomous-resolve',
    cadenceMs: 5 * 60_000,
    inputs: ['AutonomousCandidate', 'candles after the signal'],
    outputs: ['AutonomousOutcome'],
    storesIn: ['AutonomousOutcome'],
    marketData: ['dhan', 'binance'],
    analysesMarket: true,
    findings: 'outcome per candidate (would have hit target / stop)',
    decisionPath: 'Base rates read by the Trader CEO historical-memory finding',
    gate: { env: 'AUTONOMOUS_OBSERVER_ENABLED', defaultOn: false },
    telemetry: { heartbeat: true, leaseJob: 'autonomous-resolve' },
  },
  {
    id: 'api.sentinel-benchmark',
    name: 'Sentinel benchmark attach',
    kind: 'service',
    layer: 'intelligence',
    process: 'api',
    responsibilities: ["Attaches Sentinel's view of the same moment to each journalled scan, after the brain decided"],
    source: `${AUTO}sentinel-benchmark.service.ts`,
    trigger: 'Each journalled scan',
    cadenceMs: null,
    inputs: ['AutonomousScan'],
    outputs: ['benchmark columns on AutonomousScan'],
    storesIn: ['AutonomousScan'],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: {},
    parent: 'api.autonomous-observer',
  },
  {
    id: 'api.paper-execution',
    name: 'Path A paper execution loop',
    kind: 'orchestrator',
    layer: 'decision',
    process: 'api',
    responsibilities: ['Evaluates each enabled Sentinel execution profile, applies policy, calibration, halt and authorization, places PAPER entries'],
    source: `${PAPER}paper-execution.service.ts`,
    trigger: '30 s timer under lease paper-execution-evaluate',
    cadenceMs: 30_000,
    inputs: ['ExecutionProfile', 'Sentinel /execution/evaluate verdict'],
    outputs: ['ExecutionEvaluationLog', 'ExecutionIntent', 'PAPER Order'],
    storesIn: ['ExecutionEvaluationLog', 'ExecutionIntent', 'Order'],
    marketData: ['dhan'],
    analysesMarket: false,
    findings: null,
    decisionPath: 'Places PAPER orders through OrderService after the 14-check policy',
    gate: { env: 'PAPER_EXECUTION_ENABLED', defaultOn: false },
    telemetry: { heartbeat: true, leaseJob: 'paper-execution-evaluate' },
  },
  {
    id: 'api.paper-position-manager',
    name: 'Path A position manager',
    kind: 'background-worker',
    layer: 'decision',
    process: 'api',
    responsibilities: ['Manages open Path A ExecutionPositions: stops, targets, square-off'],
    source: `${PAPER}position-manager.service.ts`,
    trigger: '2 s timer under lease paper-execution-manage',
    cadenceMs: 2_000,
    inputs: ['ExecutionPosition', 'live price'],
    outputs: ['exit Orders'],
    storesIn: ['ExecutionPosition', 'Order'],
    marketData: ['dhan'],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    gate: { env: 'PAPER_EXECUTION_ENABLED', defaultOn: false },
    telemetry: { heartbeat: true, leaseJob: 'paper-execution-manage' },
  },
  {
    id: 'api.paper-reconciler',
    name: 'Path A outcome reconciler',
    kind: 'background-worker',
    layer: 'decision',
    process: 'api',
    responsibilities: ['Reconciles ExecutionIntents with fills and writes ExecutionOutcome'],
    source: `${PAPER}execution-lifecycle.service.ts`,
    trigger: '15 s timer under lease paper-execution-reconcile',
    cadenceMs: 15_000,
    inputs: ['ExecutionIntent', 'Order'],
    outputs: ['ExecutionOutcome'],
    storesIn: ['ExecutionOutcome', 'ExecutionJournal'],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    gate: { env: 'PAPER_EXECUTION_ENABLED', defaultOn: false },
    telemetry: { heartbeat: true, leaseJob: 'paper-execution-reconcile' },
  },
  {
    id: 'api.execution-learning',
    name: 'Execution learning cycle',
    kind: 'intelligence-engine',
    layer: 'decision',
    process: 'api',
    responsibilities: ['After the close, reviews executed trades and proposes calibration improvements'],
    source: `${PAPER}execution-learning.service.ts`,
    trigger: '5 min check under lease paper-execution-learn; does work once per session day after the close',
    // Once a day, so it is judged like an on-demand component: a quiet
    // afternoon is not a stale loop.
    cadenceMs: null,
    inputs: ['ExecutionJournal', 'ExecutionOutcome'],
    outputs: ['ExecutionLearningCycle', 'ExecutionImprovement'],
    storesIn: ['ExecutionLearningCycle', 'ExecutionImprovement'],
    marketData: [],
    analysesMarket: false,
    findings: 'learning cycle report and proposed improvements',
    decisionPath: 'Promoted improvements become StrategyCalibration, applied by Path A and reported to the Trader CEO as its calibration finding',
    gate: { env: 'PAPER_EXECUTION_ENABLED', defaultOn: false },
    telemetry: { heartbeat: true, leaseJob: 'paper-execution-learn' },
  },
  {
    id: 'api.agent-lab',
    name: 'Agent trading laboratory',
    kind: 'background-worker',
    layer: 'intelligence',
    process: 'api',
    responsibilities: ['Runs Sentinel evaluation on lab-enabled profiles and records experiment events (observation only)'],
    source: 'services/api/src/lab/lab-runner.service.ts',
    trigger: '60 s timer under lease agent-lab-observation',
    cadenceMs: 60_000,
    inputs: ['ExecutionProfile.labEnabled', 'Sentinel /execution/evaluate'],
    outputs: ['ExperimentEvent'],
    storesIn: ['ExperimentEvent'],
    marketData: [],
    analysesMarket: false,
    findings: 'experiment observations',
    decisionPath: null,
    gate: { env: 'AGENT_LAB_ENABLED', defaultOn: false },
    telemetry: { heartbeat: true, leaseJob: 'agent-lab-observation' },
  },
  {
    id: 'api.cognition-network',
    name: 'Cognition network',
    kind: 'intelligence-engine',
    layer: 'intelligence',
    process: 'api',
    responsibilities: ['Runs 17 perceptors every 5 min, corroborates percepts into episodes, raises proposals'],
    source: 'services/api/src/cognition/cognition.service.ts',
    trigger: '5 min timer under lease cognition-network',
    cadenceMs: 5 * 60_000,
    inputs: ['platform, market, learning and assistant tables'],
    outputs: ['CognitiveEpisode', 'Percept', 'CognitiveProposal'],
    storesIn: ['CognitiveEpisode', 'Percept', 'PerceptorState', 'CognitiveProposal', 'NeuralSynapse'],
    marketData: [],
    analysesMarket: false,
    findings: 'episodes and proposals',
    decisionPath: null,
    gate: { env: 'COGNITION_ENABLED', defaultOn: false },
    telemetry: { heartbeat: true, leaseJob: 'cognition-network' },
  },
  {
    id: 'api.tara-orchestrator',
    name: 'TradeW AI chat (Tara)',
    kind: 'ai-agent',
    layer: 'intelligence',
    process: 'api',
    responsibilities: ['Answers trader questions with live market evidence under the compliance gate'],
    source: 'services/api/src/ai/orchestrator/orchestrator.service.ts',
    trigger: 'POST /ai/ask',
    cadenceMs: null,
    inputs: ['user prompt', 'live quotes (bridge) and stored quotes'],
    outputs: ['reply', 'UI actions'],
    storesIn: ['AiConversation', 'AiMessage'],
    marketData: ['dhan', 'postgres-quotes'],
    analysesMarket: true,
    findings: null,
    decisionPath: null,
    telemetry: { heartbeat: true },
  },
  {
    id: 'api.research-analysis',
    name: 'Fundamental research analysis',
    kind: 'intelligence-engine',
    layer: 'intelligence',
    process: 'api',
    responsibilities: ['Summarises statements and ratios over verified company data'],
    source: 'services/api/src/research/research-analysis.service.ts',
    trigger: 'GET /research/:symbol/analysis',
    cadenceMs: null,
    inputs: ['Company', 'FinancialStatement'],
    outputs: ['analysis sections'],
    storesIn: [],
    marketData: [],
    analysesMarket: true,
    findings: null,
    decisionPath: null,
    telemetry: {},
  },
  {
    id: 'api.knowledge',
    name: 'Knowledge vault service',
    kind: 'service',
    layer: 'intelligence',
    process: 'api',
    responsibilities: ['Serves the markdown knowledge vault and its graph to the admin portal'],
    source: 'services/api/src/knowledge/knowledge.service.ts',
    trigger: 'Admin requests',
    cadenceMs: null,
    inputs: ['vault notes'],
    outputs: ['graph'],
    storesIn: [],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: {},
  },

  {
    id: 'api.paper-oms',
    name: 'Paper order service (OMS)',
    kind: 'service',
    layer: 'decision',
    process: 'api',
    responsibilities: [
      'Places every PAPER order — manual, Path A and Path B — against the paper wallet',
      'Enforces margin, lot size, venue session and the PAPER-only boundary at the point of entry',
    ],
    source: 'services/api/src/sim/order.service.ts',
    trigger: 'Called by users, Path A, Path B and the square-off / settlement sweeps',
    cadenceMs: null,
    inputs: ['order requests', 'live quotes'],
    outputs: ['orders', 'trades', 'positions', 'wallet movements'],
    storesIn: ['Order', 'Trade', 'Position', 'PaperWallet'],
    marketData: ['dhan'],
    analysesMarket: false,
    findings: null,
    decisionPath: 'The single execution point: nothing reaches a position without passing through it',
    telemetry: {},
  },

  // ───────────────────────── services/api — infrastructure workers ─────────────────────────
  ...([
    ['api.matching-engine', 'Paper matching engine', 'Fills resting PAPER limit and stop orders against live prices', 'services/api/src/sim/matching-engine.service.ts', 3_000, 'matching-engine'],
    ['api.square-off', 'Intraday square-off sweep', 'Closes intraday (MIS) PAPER positions before the venue close and cash-settles expired options', 'services/api/src/sim/square-off.service.ts', 30_000, 'square-off-sweep'],
    ['api.settlement', 'Settlement sweep', 'Settles PAPER positions on settlement dates', 'services/api/src/sim/settlement.service.ts', 5 * 60_000, 'settlement-sweep'],
    ['api.feed-health', 'Feed health watch', 'Watches the live feed for staleness and raises alerts', 'services/api/src/sim/feed-health.service.ts', 30_000, 'feed-health-watch'],
    ['api.eod-summary', 'End-of-day summary', 'Sends the end-of-day summary email', 'services/api/src/sim/eod-summary.service.ts', 10 * 60_000, 'eod-summary-email'],
    ['api.performance-snapshots', 'Performance snapshots', 'Captures daily account performance snapshots', 'services/api/src/sim/performance.service.ts', 10 * 60_000, 'performance-snapshot-sweep'],
    ['api.backtest-runner', 'Backtest runner', 'Runs queued backtests', 'services/api/src/backtest/backtest-runner.service.ts', 3_000, 'backtest-run-queue'],
    ['api.telemetry', 'Telemetry sink', 'Buffers and persists API, AI, agent and heartbeat telemetry; prunes it after the retention window', 'services/api/src/telemetry/telemetry.service.ts', 60 * 60_000, 'telemetry-retention'],
    ['api.notification-retention', 'Notification retention', 'Prunes old notification delivery logs', 'services/api/src/notification/notification.service.ts', 12 * 60 * 60_000, 'notification-log-retention'],
    ['api.stripe-retry', 'Stripe customer retry', 'Retries Stripe customer creation that failed at sign-up', 'services/api/src/billing/stripe-customer.service.ts', 10 * 60_000, 'stripe-customer-retry-sweep'],
    ['api.subscription-expiry', 'Subscription expiry sweep', 'Expires lapsed subscriptions and entitlements', 'services/api/src/entitlements/entitlements.service.ts', 10 * 60_000, 'subscription-expiry-sweep'],
    ['api.connection-monitor', 'Connection monitor', 'Evaluates every registered connection from observed traffic and records each status change', 'services/api/src/connections/connection-monitor.service.ts', 15_000, 'connection-monitor'],
    ['api.service-probe', 'Service probe', 'Probes each process’s health endpoint and records the answer', 'services/api/src/registry/service-probe.service.ts', 30_000, 'service-probe'],
    ['api.runtime-heartbeat', 'API runtime marker', 'Records when the API process was last alive', 'services/api/src/common/leader-election.ts', 10_000, 'api-runtime-heartbeat'],
  ] as const).map(
    ([id, name, duty, source, cadenceMs, leaseJob]): ComponentSpec => ({
      id,
      name,
      kind: 'background-worker',
      layer: 'infrastructure',
      process: 'api',
      responsibilities: [duty],
      source,
      trigger: `${Math.round(cadenceMs / 1000)} s timer under lease ${leaseJob}`,
      cadenceMs,
      inputs: [],
      outputs: [],
      storesIn: [],
      marketData: id === 'api.matching-engine' || id === 'api.square-off' || id === 'api.feed-health' ? ['dhan'] : [],
      analysesMarket: false,
      findings: null,
      decisionPath: null,
      ...(id === 'api.eod-summary' ? { gate: { env: 'EOD_EMAIL_ENABLED', defaultOn: false } } : {}),
      telemetry: { leaseJob, heartbeat: id === 'api.square-off' || id === 'api.feed-health' || id === 'api.connection-monitor' || id === 'api.service-probe' },
    }),
  ),

  // ───────────────────────── services/api — cognition perceptors ─────────────────────────
  perceptor('application.agent-silence', 'Agent silence', 'agents that stopped reporting'),
  perceptor('application.ai-cost', 'AI cost', 'LLM spend'),
  perceptor('application.ai-failures', 'AI failures', 'LLM call failures'),
  perceptor('application.error-rate', 'API error rate', 'HTTP error rate'),
  perceptor('application.latency', 'API latency', 'HTTP latency'),
  perceptor('application.stuck-orders', 'Stuck orders', 'orders pending too long'),
  perceptor('assistant.conversation', 'Assistant conversation', 'assistant usage'),
  perceptor('assistant.latency', 'Assistant latency', 'assistant response time'),
  perceptor('assistant.refusals', 'Assistant refusals', 'assistant refusals'),
  perceptor('learning.concept-promotions', 'Concept promotions', 'concept promotions'),
  perceptor('learning.concept-quality', 'Concept quality', 'concept quality'),
  perceptor('learning.corpus-growth', 'Corpus growth', 'knowledge corpus growth'),
  perceptor('market.news', 'Market news', 'news flow'),
  perceptor('market.publication-gate', 'Publication gate', 'Sentinel surfacing rate'),
  perceptor('market.sentinel-observations', 'Sentinel observations', 'Sentinel observation volume'),
  perceptor('platform.auth-anomaly', 'Auth anomaly', 'sign-in anomalies'),
  perceptor('platform.job-leases', 'Job leases', 'lease health'),

  // ───────────────────────── services/sentinel ─────────────────────────
  {
    id: 'sentinel.orchestrator',
    name: 'Sentinel Layer B orchestrator',
    kind: 'orchestrator',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Runs the Layer B engines on a snapshot, scores confidence, drives the state machine and the publication gate'],
    source: SO,
    trigger: 'POST /observe and POST /execution/evaluate',
    cadenceMs: null,
    inputs: ['MarketSnapshot (candles, chain)', 'user trades', 'cached Layer A run'],
    outputs: ['ObserveResponse', 'SentinelObservation'],
    storesIn: ['SentinelObservation', 'MemoryRecord'],
    marketData: ['dhan', 'postgres-candles'],
    analysesMarket: true,
    findings: 'observation with confidence (0..100) and market state',
    decisionPath: 'ExecutionEvaluation verdict → Path A, and the Trader CEO Layer B finding',
    telemetry: { system: 'sentinel', agent: 'orchestrator', runTriggers: ['observe'] },
  },
  layerB('market-technical', 'Market technical engine', 'Structure: EMA, RSI, VWAP, CPR, volume, OI, IV, breadth', 'services/sentinel/src/intelligence/market-intelligence.service.ts', { marketData: ['dhan', 'postgres-candles'] }),
  layerB('emotion', 'Emotion engine', "The trader's own pacing, sizing drift and loss streaks", 'services/sentinel/src/intelligence/emotion-intelligence.service.ts', { analysesMarket: false }),
  layerB('trap-safety', 'Trap safety engine', 'Sweeps, false breakouts, expiry traps', 'services/sentinel/src/intelligence/trap-intelligence.service.ts'),
  layerB('news', 'News engine', 'Classifies newswire events', 'services/sentinel/src/intelligence/news-intelligence.service.ts', { marketData: ['news'] }),
  layerB('compliance-audit', 'Compliance audit', 'Labels each observation with a SEBI category and its evidence', 'services/sentinel/src/compliance/compliance.service.ts', { analysesMarket: false, findings: 'compliance label', decisionPath: null }),
  {
    id: 'sentinel.execution-evaluation',
    name: 'Sentinel execution evaluation (5 gates + 3 strikes)',
    kind: 'strategy-module',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Evaluates built-in and user strategies through 5 gates and 3 strikes into an execution verdict'],
    source: 'services/sentinel/src/execution/execution-evaluation.service.ts',
    trigger: 'POST /execution/evaluate (Path A every 30 s per profile, lab)',
    cadenceMs: null,
    inputs: ['symbol', 'profile filters', 'Layer B observation'],
    outputs: ['ExecutionEvaluationDto (side, strategy, reasons)'],
    storesIn: [],
    marketData: ['dhan', 'postgres-candles'],
    analysesMarket: true,
    findings: 'execution verdict: side or WAIT with the failing gate',
    decisionPath: 'Path A policy → OrderService; logged in ExecutionEvaluationLog, read by the Trader CEO',
    telemetry: {},
  },
  {
    id: 'sentinel.intelligence-desk',
    name: 'Sentinel Layer A intelligence desk',
    kind: 'orchestrator',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Builds SharedMarketState, runs 9 agents in parallel plus a deliberation round, compliance veto last'],
    source: SI,
    trigger: 'POST /intelligence/reason and the market-watch sweep',
    cadenceMs: null,
    inputs: ['SharedMarketState', 'BM25 corpus', 'concept graph'],
    outputs: ['ReasoningRun (cached as latestRun)'],
    storesIn: [],
    marketData: ['dhan', 'postgres-candles'],
    analysesMarket: true,
    findings: 'synthesis with consensus, cross-check conflicts and citations',
    decisionPath: 'latestRun → Layer B corroboration (soft) and the Trader CEO Layer A finding',
    telemetry: { system: 'sentinel', runTriggers: ['reason', 'watch'] },
  },
  layerA('market-intelligence', 'Market intelligence', 'Regime, structure, multi-timeframe trend'),
  layerA('strategy-intelligence', 'Strategy intelligence', 'Whether a book-derived setup is confirming now'),
  layerA('news-intelligence', 'News intelligence', 'Whether an event changes how the structure reads', { marketData: ['news'] }),
  layerA('options-chain-intelligence', 'Options chain intelligence', 'PCR, OI walls, max pain, positioning', { marketData: ['dhan'] }),
  layerA('risk-intelligence', 'Risk intelligence', 'Session, volatility and drawdown risk'),
  layerA('emotion-intelligence', 'Emotion intelligence', "The trader's behavioural state", { analysesMarket: false }),
  layerA('trap-intelligence', 'Trap intelligence', 'Retail traps and liquidity sweeps'),
  layerA('historical-pattern-intelligence', 'Historical pattern intelligence', 'Base rates and analogue matches from memory'),
  layerA('compliance-intelligence', 'Compliance intelligence', 'Audits every verdict for directive language; can veto the run', { analysesMarket: false, findings: 'pass or veto' }),
  layerA('learning-intelligence', 'Learning intelligence', 'Concepts and corpus passages that explain the moment'),
  {
    id: 'sentinel.market-watch',
    name: 'Market watch sweep',
    kind: 'background-worker',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Every minute, snapshots each watched symbol and runs Layer A in the background'],
    source: 'services/sentinel/src/sentinel-intelligence/watch/market-watch.service.ts',
    trigger: 'Timer (watchIntervalMs, default 60 s)',
    cadenceMs: 60_000,
    inputs: ['live snapshot per watched symbol'],
    outputs: ['Layer A runs'],
    storesIn: [],
    marketData: ['dhan'],
    analysesMarket: true,
    findings: null,
    decisionPath: 'Keeps latestRun fresh for Layer B and the Trader CEO',
    telemetry: { system: 'sentinel', runTriggers: ['watch'], heartbeat: true },
  },
  {
    id: 'sentinel.neural-brain',
    name: 'Neural brain (pattern memory)',
    kind: 'intelligence-engine',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Stores pattern occurrences with embeddings and answers similarity search'],
    source: 'services/sentinel/src/brain/pattern-recognition.service.ts',
    trigger: 'Each /observe, the market-watch sweep, /brain/search',
    cadenceMs: null,
    inputs: ['pattern observations'],
    outputs: ['MemoryRecord', 'similar patterns'],
    storesIn: ['MemoryRecord', 'GraphNode'],
    marketData: [],
    analysesMarket: true,
    findings: 'similar historical patterns',
    decisionPath: 'Base rates for the historical-pattern agent',
    telemetry: {},
  },
  {
    id: 'sentinel.outcome-learning',
    name: 'Sentinel outcome learning',
    kind: 'background-worker',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Labels what happened after each stored pattern (15 min+) so base rates can be computed'],
    source: 'services/sentinel/src/brain/outcome-learning.service.ts',
    trigger: '60 s timer',
    cadenceMs: 60_000,
    inputs: ['MemoryRecord', 'later candles'],
    outputs: ['MemoryRecord outcome metadata'],
    storesIn: ['MemoryRecord'],
    marketData: ['postgres-candles'],
    analysesMarket: true,
    findings: 'pattern outcomes',
    decisionPath: 'Base rates for Layer A historical-pattern intelligence',
    telemetry: { heartbeat: true },
  },
  {
    id: 'sentinel.adaptive-calibration',
    name: 'Sentinel adaptive calibration',
    kind: 'background-worker',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Adjusts engine weights from labelled outcomes'],
    source: 'services/sentinel/src/improvement/adaptive-calibration.service.ts',
    trigger: '15 min check; does work once per IST day',
    cadenceMs: null,
    inputs: ['MemoryRecord outcomes'],
    outputs: ['in-memory weights'],
    storesIn: [],
    marketData: [],
    analysesMarket: false,
    findings: 'weight adjustments',
    decisionPath: 'Weights the Layer B confidence engine',
    telemetry: { heartbeat: true },
  },
  {
    id: 'sentinel.ingestion-queue',
    name: 'Learning ingestion queue',
    kind: 'background-worker',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Ingests trading books into the knowledge corpus'],
    source: 'services/sentinel/src/learning/ingestion-queue.service.ts',
    trigger: 'Worker timer; auto-scan off by default',
    cadenceMs: null,
    inputs: ['books directory'],
    outputs: ['corpus chunks'],
    storesIn: ['MemoryRecord'],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: {},
  },
  {
    id: 'sentinel.candle-provider',
    name: 'Sentinel market-data provider',
    kind: 'data-provider',
    layer: 'infrastructure',
    process: 'sentinel',
    responsibilities: ['Fetches candles, quotes and option chains from the bridge with a Postgres candle fallback'],
    source: 'services/sentinel/src/market-data/candle-market-data.provider.ts',
    trigger: 'Every Sentinel analysis',
    cadenceMs: null,
    inputs: ['bridge /candles /quotes /optionchain', 'Candle table'],
    outputs: ['MarketSnapshot'],
    storesIn: [],
    marketData: ['dhan', 'postgres-candles'],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: {},
  },
  {
    id: 'sentinel.reasoning-platform',
    name: 'Reasoning and learning platform',
    kind: 'intelligence-engine',
    layer: 'intelligence',
    process: 'sentinel',
    responsibilities: ['Courses, quizzes, the AI teacher and knowledge retrieval'],
    source: 'services/sentinel/src/reasoning/knowledge-retrieval.service.ts',
    trigger: 'HTTP /learning/* and /reasoning/*',
    cadenceMs: null,
    inputs: ['ConceptNode', 'corpus'],
    outputs: ['courses, explanations'],
    storesIn: [],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: {},
  },

  // ───────────────────────── services/sentinel-py ─────────────────────────
  {
    id: 'sentinel-py.watch-poller',
    name: 'Watch poller',
    kind: 'background-worker',
    layer: 'intelligence',
    process: 'sentinel-py',
    responsibilities: ["Every 15 s evaluates each user's active strategy watch and alerts on state changes"],
    source: 'services/sentinel-py/app/watch/poller.py',
    trigger: '15 s loop under lease sentinel-py-watch-sweep',
    cadenceMs: 15_000,
    inputs: ['WatchSession', 'bridge /candles and /candles/option'],
    outputs: ['WatchObservation', 'notifications'],
    storesIn: ['WatchSession', 'WatchObservation'],
    marketData: ['dhan'],
    analysesMarket: true,
    findings: 'watch state (IDLE / FORMING / CONFIRMED / IN_TRADE)',
    decisionPath: 'User notifications only; not wired to any execution path',
    telemetry: { heartbeat: true, leaseJob: 'sentinel-py-watch-sweep', probed: true },
  },
  {
    id: 'sentinel-py.strategy-parser',
    name: 'Strategy parser',
    kind: 'strategy-module',
    layer: 'intelligence',
    process: 'sentinel-py',
    responsibilities: ['Parses a natural-language strategy into a structured, checkable contract'],
    source: 'services/sentinel-py/app/strategy/parser.py',
    trigger: 'HTTP request',
    cadenceMs: null,
    inputs: ['strategy text'],
    outputs: ['UserStrategy'],
    storesIn: ['UserStrategy'],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: {},
  },

  // ───────────────────────── services/tradew-ai ─────────────────────────
  {
    id: 'tradew-ai.assistant-planner',
    name: 'Assistant planner',
    kind: 'ai-agent',
    layer: 'intelligence',
    process: 'tradew-ai',
    responsibilities: ['Turns an utterance plus workspace context into a validated navigation plan'],
    source: 'services/tradew-ai/src/assistant/assistant.service.ts',
    trigger: 'POST /assistant/interpret',
    cadenceMs: null,
    inputs: ['utterance', 'workspace context'],
    outputs: ['plan (goal + steps)'],
    storesIn: [],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: { system: 'tradew-ai', agent: 'assistant-planner', heartbeat: true, probed: true },
  },

  // ───────────────────────── market data processes ─────────────────────────
  {
    id: 'live-feed.bridge',
    name: 'Dhan live-feed bridge',
    kind: 'data-provider',
    layer: 'infrastructure',
    process: 'live-feed',
    responsibilities: ['Holds the Dhan WebSocket, serves quotes, candles and option chains with rate-limit guards'],
    source: 'services/market-data/scripts/live-feed-server.ts',
    trigger: 'Continuous WebSocket + on-demand REST',
    cadenceMs: null,
    inputs: ['Dhan WebSocket and REST'],
    outputs: ['/quotes', '/candles', '/optionchain', '/stream'],
    storesIn: [],
    marketData: ['dhan'],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: { probed: true },
  },
  {
    id: 'market-data.ingestor',
    name: 'Market-data ingestor',
    kind: 'data-provider',
    layer: 'infrastructure',
    process: 'market-data-ingestor',
    responsibilities: ['Writes Quote ticks and syncs the instrument universe'],
    source: 'services/market-data/src/main.ts',
    trigger: 'Continuous (2 s flush)',
    cadenceMs: null,
    inputs: ['simulated or Dhan ticks'],
    outputs: ['Quote', 'UniverseInstrument'],
    storesIn: ['Quote', 'Instrument', 'UniverseInstrument'],
    marketData: ['dhan'],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    telemetry: { probed: true },
  },
  {
    id: 'company-data.ingestion',
    name: 'Company filings ingestion',
    kind: 'background-worker',
    layer: 'infrastructure',
    process: 'company-data',
    responsibilities: ['Claims ingestion jobs and loads NSE filings'],
    source: 'services/company-data/src/ingestion/ingestion-scheduler.service.ts',
    trigger: '60 s timer',
    cadenceMs: 60_000,
    inputs: ['NSE filings'],
    outputs: ['Company', 'FinancialStatement'],
    storesIn: ['Company', 'FinancialStatement', 'IngestionJob'],
    marketData: [],
    analysesMarket: false,
    findings: null,
    decisionPath: null,
    gate: { env: 'COMPANY_DATA_INGESTION_ENABLED', defaultOn: false },
    telemetry: { probed: true },
  },
];

export function componentById(id: string): ComponentSpec | undefined {
  return COMPONENTS.find((c) => c.id === id);
}

/** Resolve an `AgentActivity` (system, agent) pair to its component. */
export function componentForAgent(system: string, agent: string): ComponentSpec | undefined {
  return COMPONENTS.find((c) => c.telemetry.system === system && c.telemetry.agent === agent);
}

/** Whether a gate is on, read from an environment. */
export function gateIsOn(gate: ComponentGate | undefined, env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  if (!gate) return true;
  const raw = (env[gate.env] ?? '').trim().toLowerCase();
  if (gate.onValues || gate.offValues) {
    if (!raw) return gate.defaultOn;
    if (gate.onValues) return gate.onValues.includes(raw);
    return !(gate.offValues as string[]).includes(raw);
  }
  return gate.defaultOn ? raw !== 'false' : raw === 'true';
}

/**
 * The label and one-line role the admin agent network has always shown for
 * each (system, agent). Kept verbatim when that roster began to be derived from
 * this catalog, so the existing screen did not change. Pinned by a test: every
 * catalog component with a telemetry agent must have an entry here.
 */
export const ROSTER_DISPLAY: Record<string, { label: string; role: string }> = {
  'sentinel|orchestrator': { label: 'Orchestrator', role: "The only user-facing voice on /observe. Synthesises corroborating signals into one message." },
  'sentinel|market-technical': { label: 'Market Technical', role: "Observes structure — EMA, RSI, VWAP, CPR, volume, OI, IV, breadth." },
  'sentinel|emotion': { label: 'Emotion', role: "Observes the trader's own pacing, sizing drift and loss streaks." },
  'sentinel|trap-safety': { label: 'Trap Safety', role: "Composite trap detection — sweeps, false breakouts, expiry traps." },
  'sentinel|news': { label: 'News', role: "Newswire scan — classifies events into the standard categories." },
  'sentinel|compliance-audit': { label: 'Compliance Audit', role: "Labels each observation with a SEBI category and its evidence." },
  'sentinel|market-intelligence': { label: 'Market Intelligence', role: "Reads the shared snapshot and reports a stance on current structure." },
  'sentinel|strategy-intelligence': { label: 'Strategy Intelligence', role: "Whether a named, book-derived setup is confirming on this chart right now." },
  'sentinel|news-intelligence': { label: 'News Intelligence', role: "Whether an event changes how the structure reads — volatility, never direction." },
  'sentinel|options-chain-intelligence': { label: 'Options Chain Intelligence', role: "Positioning in the chain — OI, IV, and what the strikes imply." },
  'sentinel|risk-intelligence': { label: 'Risk Intelligence', role: "Exposure and hazard from the computed risk assessment." },
  'sentinel|emotion-intelligence': { label: 'Emotion Intelligence', role: "The trader's own behavioural state, from their recent trades." },
  'sentinel|trap-intelligence': { label: 'Trap Intelligence', role: "Trap structure in the current tape — sweeps, false breaks, expiry effects." },
  'sentinel|historical-pattern-intelligence': { label: 'Historical Pattern', role: "What happened last time this shape appeared, by self-similarity and live base rate." },
  'sentinel|compliance-intelligence': { label: 'Compliance Intelligence', role: "Audits every agent’s output for directive language. Can veto a run outright." },
  'sentinel|learning-intelligence': { label: 'Learning Intelligence', role: "The concepts and corpus passages that explain what is happening." },
  'tradew-ai|assistant-planner': { label: 'Assistant Planner', role: "Turns an utterance plus workspace context into a validated navigation plan." },
  'autonomous|autonomous-setup-scanner': { label: 'Setup Scanner', role: "Scans every watched index for a named setup confirming on 15m structure." },
  'autonomous|autonomous-brain': { label: 'Autonomous Brain', role: "Runs the execution gates on an accepted candidate and places the paper order. The identity on Order.placedByAgent." },
  'autonomous|trader-ceo': { label: 'Trader CEO', role: 'Weighs StrategyCore, Sentinel Layer A and Layer B, history and calibration into one recorded verdict per opportunity. Shadow by default.' },
  'autonomous|autonomous-position-manager': { label: 'Position Manager', role: "Advances the stop, trails, and exits money already committed. Runs before the scan, every pass." },
};
