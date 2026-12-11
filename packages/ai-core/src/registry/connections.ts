import type { ComponentGate, ProcessId } from './catalog';

/**
 * Every connection between TradeW's agents and processes that carries real
 * work, and how each one is measured.
 *
 * A connection is drawn green only when traffic was OBSERVED on it: an HTTP
 * call that came back, an in-process hand-off that returned, a forwarded batch
 * that arrived, rows that were written. Nothing here is inferred from the code
 * graph — the code graph says a connection CAN exist; this registry plus the
 * per-minute metrics say whether it DID.
 *
 * How traffic is observed, per transport:
 *  · `http`       — the caller's global `fetch` is wrapped once at boot
 *                   (`installFetchObserver`); each call is matched to a
 *                   connection by destination process and path. A call that
 *                   matches no listed connection is still recorded, as
 *                   `<from>-><to>:unlisted`, so an undocumented dependency
 *                   shows up instead of vanishing.
 *  · `in-process` — `recordEdge` at the hand-off, or automatically from
 *                   `trackAgent` for agents an orchestrator calls (`viaAgent`).
 *  · `telemetry`  — recorded by the RECEIVER (the API's ingress), because a
 *                   sender that cannot reach the API cannot report that either.
 *  · `database`   — the API reads the age of the newest row the writer
 *                   produced (`freshnessQuery`); there is no call to observe.
 */
export type ConnectionTransport = 'http' | 'in-process' | 'telemetry' | 'database';

export interface ConnectionSpec {
  id: string;
  /** Component id (or process id for process-level links). */
  from: string;
  to: string;
  fromProcess: ProcessId;
  toProcess: ProcessId;
  transport: ConnectionTransport;
  /** What flows over it, in operator words. */
  carries: string;
  /**
   * DECLARED callers, when `from` is a process: the components whose code
   * makes these calls. Traffic is measured per process, not per caller, so
   * this list must never be used to light a component-level link — the
   * console draws HTTP links process → process and shows this as "declared".
   */
  callers?: string[];
  /** HTTP: path prefixes (relative to the destination's base URL) that belong to this connection. */
  paths?: string[];
  /** In-process via `trackAgent`: the (system, agent) whose tracked calls ARE this connection. */
  viaAgent?: { system: string; agent: string };
  /** Expected interval between transmissions while expected at all; null = on demand. */
  expectedIntervalMs: number | null;
  /** Only expected while an Indian market session is open (NSE hours). */
  sessionBound?: boolean;
  /** The connection only exists when this switch is on (read in the API's env). */
  gate?: ComponentGate;
  /** Database transport: how stale the newest row may be before the link is stale. */
  maxFreshnessMs?: number;
  /** Mean latency above this marks the link degraded. */
  latencyBudgetMs?: number;
  /**
   * HTTP: a 404 here is a negative ANSWER (unknown symbol, no such contract),
   * so the link worked. Unset, a 404 means the route itself is missing — the
   * wrong service on the port — and the link is failing.
   */
  notFoundIsAnswer?: boolean;
}

const SENTINEL_CALLERS = ['api.tara-orchestrator', 'api.research-analysis'];

function http(
  from: ProcessId,
  to: ProcessId,
  purpose: string,
  carries: string,
  paths: string[],
  extra: Partial<ConnectionSpec> = {},
): ConnectionSpec {
  return {
    id: `${from}->${to}:${purpose}`,
    from,
    to,
    fromProcess: from,
    toProcess: to,
    transport: 'http',
    carries,
    paths,
    expectedIntervalMs: null,
    latencyBudgetMs: 3_000,
    ...extra,
  };
}

function agentEdge(system: string, agent: string, from: string, to: string, process: ProcessId, carries: string): ConnectionSpec {
  return {
    id: `${from}->${to}`,
    from,
    to,
    fromProcess: process,
    toProcess: process,
    transport: 'in-process',
    carries,
    viaAgent: { system, agent },
    expectedIntervalMs: null,
  };
}

function inProcess(from: string, to: string, process: ProcessId, carries: string, extra: Partial<ConnectionSpec> = {}): ConnectionSpec {
  return { id: `${from}->${to}`, from, to, fromProcess: process, toProcess: process, transport: 'in-process', carries, expectedIntervalMs: null, ...extra };
}

function telemetryLink(from: Exclude<ProcessId, 'api'>): ConnectionSpec {
  return {
    id: `${from}->api:telemetry`,
    from,
    to: 'api.telemetry',
    fromProcess: from,
    toProcess: 'api',
    transport: 'telemetry',
    carries: 'Agent runs, transitions, LLM calls, heartbeats and connection metrics',
    // Senders flush every 2 s when they have anything; their loops beat at
    // least once a minute, so a live sender delivers at least that often.
    expectedIntervalMs: from === 'tradew-ai' ? null : 60_000,
    gate: { env: 'TELEMETRY_INGEST_URL', defaultOn: false },
  };
}

const LAYER_B_ENGINES: Array<[string, string]> = [
  ['market-technical', 'Market technical engine'],
  ['emotion', 'Emotion engine'],
  ['trap-safety', 'Trap & safety engine'],
  ['news', 'News engine'],
];

const LAYER_A_AGENTS = [
  'market-intelligence',
  'strategy-intelligence',
  'news-intelligence',
  'options-chain-intelligence',
  'risk-intelligence',
  'emotion-intelligence',
  'trap-intelligence',
  'historical-pattern-intelligence',
  'compliance-intelligence',
  'learning-intelligence',
];

export const CONNECTIONS: ConnectionSpec[] = [
  // ───────────── API → Sentinel (HTTP) ─────────────
  http('api', 'sentinel', 'execution-evaluate', 'Path A trade candidates for a Layer B verdict (approve / reject / size)', ['/execution/evaluate'], {
    callers: ['api.paper-execution', 'api.agent-lab'],
    latencyBudgetMs: 20_000,
  }),
  http('api', 'sentinel', 'observe', 'Market observations, explanations and the observation timeline (Layer B)', ['/observe', '/market-observation', '/observations', '/explain', '/timeline'], {
    callers: SENTINEL_CALLERS,
    latencyBudgetMs: 20_000,
  }),
  http('api', 'sentinel', 'intelligence', 'Layer A desk questions and the latest desk run', ['/intelligence'], {
    // Not the benchmark: it reads ExecutionEvaluationLog and calls nothing.
    callers: ['api.tara-orchestrator', 'api.trader-ceo'],
    latencyBudgetMs: 30_000,
  }),
  http('api', 'sentinel', 'learning', 'Brain search, strategy stats, calibration and market-close review', ['/learning', '/brain', '/strategies', '/improvement', '/market-close', '/reasoning'], {
    callers: ['api.tara-orchestrator', 'api.execution-learning'],
    notFoundIsAnswer: true,
  }),
  http('api', 'sentinel', 'backtest', 'Backtest scans', ['/backtest'], { callers: ['api.backtest-runner'], latencyBudgetMs: 60_000 }),

  // ───────────── API → other services (HTTP) ─────────────
  http('api', 'sentinel-py', 'strategies', 'Natural-language strategy parsing and watch management', ['/'], { callers: ['api.tara-orchestrator'], notFoundIsAnswer: true }),
  http('api', 'tradew-ai', 'assistant', 'Utterances for the assistant planner; plans back', ['/assistant'], { callers: ['api.tara-orchestrator'], latencyBudgetMs: 20_000 }),

  // ───────────── API → live-feed bridge (HTTP) ─────────────
  http('api', 'live-feed', 'quotes', 'Live LTP / bid / ask for fills, marks and position management', ['/quotes'], {
    callers: ['api.matching-engine', 'api.paper-position-manager', 'api.autonomous-position-manager', 'api.square-off'],
    sessionBound: true,
    latencyBudgetMs: 1_500,
  }),
  http('api', 'live-feed', 'candles', 'Intraday candles for the setup scanner and contract selection', ['/candles'], {
    notFoundIsAnswer: true,
    callers: ['api.autonomous-setup-scanner', 'api.autonomous-brain'],
    expectedIntervalMs: 60_000,
    sessionBound: true,
    gate: { env: 'AUTONOMOUS_OBSERVER_ENABLED', defaultOn: false },
  }),
  http('api', 'live-feed', 'instruments', 'Instrument and option-contract resolution', ['/instrument'], { callers: ['api.paper-execution', 'api.autonomous-brain'], notFoundIsAnswer: true }),
  http('api', 'live-feed', 'option-chain', 'Option chains for contract selection', ['/optionchain'], { callers: ['api.autonomous-brain'], latencyBudgetMs: 6_000, notFoundIsAnswer: true }),
  http('api', 'live-feed', 'status', 'Feed state (connected, last tick) for the feed-health watch', ['/status'], {
    callers: ['api.feed-health'],
    expectedIntervalMs: 30_000,
  }),

  // ───────────── Sentinel / sentinel-py → live-feed (HTTP) ─────────────
  http('sentinel', 'live-feed', 'candles', 'Candles for the market watch, Layer B engines and Layer A agents', ['/candles', '/quotes', '/optionchain'], {
    callers: ['sentinel.candle-provider'],
    notFoundIsAnswer: true,
    expectedIntervalMs: 60_000,
    sessionBound: true,
  }),
  http('sentinel-py', 'live-feed', 'candles', 'Index and option candles for watched strategies', ['/candles'], {
    callers: ['sentinel-py.watch-poller'],
    sessionBound: true,
  }),

  // ───────────── sentinel-py → API (HTTP, recorded at the API) ─────────────
  {
    id: 'sentinel-py->api:notify',
    from: 'sentinel-py.watch-poller',
    to: 'api',
    fromProcess: 'sentinel-py',
    toProcess: 'api',
    transport: 'http',
    carries: 'Watch transitions (setup forming / triggered / in trade / exited) for user notification',
    paths: ['/internal/sentinel-py/notify'],
    expectedIntervalMs: null,
  },

  // ───────────── telemetry forwarding (recorded at the API) ─────────────
  telemetryLink('sentinel'),
  telemetryLink('sentinel-py'),
  telemetryLink('tradew-ai'),

  // ───────────── database hand-off ─────────────
  {
    id: 'market-data.ingestor->api:quotes',
    from: 'market-data.ingestor',
    to: 'api',
    fromProcess: 'market-data-ingestor',
    toProcess: 'api',
    transport: 'database',
    carries: 'Live ticks written to Quote, read by the API when the bridge is not consulted directly',
    expectedIntervalMs: 60_000,
    sessionBound: true,
    maxFreshnessMs: 120_000,
  },

  // ───────────── API in-process: Path B ─────────────
  inProcess('api.autonomous-observer', 'api.autonomous-setup-scanner', 'api', 'Watched symbols for a setup scan, once per pass', {
    expectedIntervalMs: 60_000,
    sessionBound: true,
    gate: { env: 'AUTONOMOUS_OBSERVER_ENABLED', defaultOn: false },
  }),
  inProcess('api.autonomous-setup-scanner', 'api.autonomous-brain', 'api', 'Accepted setup candidates handed to the execution gates (engine on only)', {
    gate: { env: 'AUTONOMOUS_ENGINE_ENABLED', defaultOn: false },
  }),
  inProcess('api.autonomous-setup-scanner', 'api.trader-ceo', 'api', 'Accepted, journalled candidates (the StrategyCore finding) for a verdict', {
    gate: { env: 'TRADER_CEO_MODE', defaultOn: true, offValues: ['off'] },
  }),
  {
    id: 'api.paper-execution->api.trader-ceo',
    from: 'api.paper-execution',
    to: 'api.trader-ceo',
    fromProcess: 'api',
    toProcess: 'api',
    transport: 'database',
    carries: "Sentinel's Layer B verdict (ExecutionEvaluationLog, written by Path A) weighed by a CEO decision; recorded only when a fresh row was consumed",
    expectedIntervalMs: null,
    gate: { env: 'TRADER_CEO_MODE', defaultOn: true, offValues: ['off'] },
  },
  inProcess('api.trader-ceo', 'api.autonomous-brain', 'api', 'The verdict applied before the execution gates (TRADER_CEO_MODE=active with the engine armed)', {
    gate: { env: 'TRADER_CEO_MODE', defaultOn: false, onValues: ['active'] },
  }),
  inProcess('api.autonomous-brain', 'api.paper-oms', 'api', 'Accepted Path B entries as PAPER orders', {
    gate: { env: 'AUTONOMOUS_ENGINE_ENABLED', defaultOn: false },
  }),
  inProcess('api.autonomous-position-manager', 'api.paper-oms', 'api', 'Path B exits (stop, target, square-off) as PAPER orders'),

  // ───────────── API in-process: Path A ─────────────
  inProcess('api.paper-execution', 'api.paper-oms', 'api', 'Path A entries approved by Sentinel, as PAPER orders'),
  inProcess('api.paper-position-manager', 'api.paper-oms', 'api', 'Path A exits and reductions as PAPER orders'),

  // ───────────── Sentinel in-process: Layer B engines → orchestrator ─────────────
  ...LAYER_B_ENGINES.map(([agent, label]) =>
    agentEdge('sentinel', agent, `sentinel.engine.${agent}`, 'sentinel.orchestrator', 'sentinel', `${label} verdict for the observation`),
  ),
  // ───────────── Sentinel in-process: Layer A agents → desk ─────────────
  ...LAYER_A_AGENTS.map((agent) =>
    agentEdge('sentinel', agent, `sentinel.si.${agent}`, 'sentinel.intelligence-desk', 'sentinel', 'Agent verdict (stance, confidence, evidence) for the desk synthesis'),
  ),
];

const BY_ID = new Map(CONNECTIONS.map((c) => [c.id, c]));

export function connectionById(id: string): ConnectionSpec | undefined {
  return BY_ID.get(id);
}

/** The id under which an HTTP call matching no listed connection is recorded. */
export function unlistedConnectionId(from: ProcessId, to: ProcessId): string {
  return `${from}->${to}:unlisted`;
}

/** Which listed HTTP connection a call from `from` to `to` at `path` belongs to. */
export function httpConnectionFor(from: ProcessId, to: ProcessId, path: string): string {
  let best: { id: string; len: number } | null = null;
  for (const c of CONNECTIONS) {
    if (c.transport !== 'http' || c.fromProcess !== from || c.toProcess !== to) continue;
    for (const p of c.paths ?? []) {
      const hit = p === '/' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`) || path.startsWith(`${p}?`);
      if (hit && (!best || p.length > best.len)) best = { id: c.id, len: p.length };
    }
  }
  return best?.id ?? unlistedConnectionId(from, to);
}

const BY_AGENT = new Map(
  CONNECTIONS.filter((c) => c.viaAgent).map((c) => [`${c.viaAgent!.system}|${c.viaAgent!.agent}`, c.id]),
);

/** The in-process connection a tracked agent call represents, if any. */
export function agentConnectionFor(system: string | undefined, agent: string): string | undefined {
  return system ? BY_AGENT.get(`${system}|${agent}`) : undefined;
}
