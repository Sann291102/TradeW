'use client';

/**
 * Client-side admin API.
 *
 * All calls go to /api/proxy/* — the Next.js Route Handlers that attach the
 * operator token server-side and forward to services/api/admin/*. The raw
 * ADMIN_API_TOKEN is never in the browser; the session cookie is the auth
 * signal the proxy checks before forwarding.
 *
 * This module mirrors the interface of apps/web/src/lib/admin/api.ts so page
 * components transplanted from apps/web need only a single import-path change.
 */

export class AdminApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
  }
}

export async function adminApi<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/proxy${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new AdminApiError(
      (body as { message?: string }).message || `Request failed (${res.status})`,
      res.status,
    );
  }
  return (await res.json()) as T;
}

/**
 * Subscribe to the live agent SSE stream.
 *
 * EventSource sends cookies automatically for same-origin requests, so the
 * session cookie flows to /api/stream without any extra credentials. The Route
 * Handler there checks the cookie and proxies to services/api with the operator
 * token — the token never touches the browser.
 */
export function subscribeToAgentStream(handlers: {
  onActivity?: (event: AgentActivityFrame) => void;
  onRun?: (event: AgentRunFrame) => void;
  onAi?: (event: AiCallFrame) => void;
  onOpen?: () => void;
  onError?: () => void;
}): () => void {
  if (typeof window === 'undefined') return () => undefined;

  const source = new EventSource('/api/stream');
  source.onopen = () => handlers.onOpen?.();
  source.onerror = () => handlers.onError?.();

  const on = <T,>(name: string, fn?: (e: T) => void) => {
    if (!fn) return;
    source.addEventListener(name, (e) => {
      try { fn(JSON.parse((e as MessageEvent).data) as T); } catch { /* ignore */ }
    });
  };

  on<AgentActivityFrame>('activity', handlers.onActivity);
  on<AgentRunFrame>('run', handlers.onRun);
  on<AiCallFrame>('ai', handlers.onAi);

  return () => source.close();
}

export function subscribeToChanges(
  onChange: (ev: ActivityEvent) => void,
  handlers: { onOpen?: () => void; onError?: () => void } = {},
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  const source = new EventSource('/api/stream/knowledge');
  source.onopen = () => handlers.onOpen?.();
  source.addEventListener('change', (e) => {
    try { onChange(JSON.parse((e as MessageEvent).data) as ActivityEvent); } catch { /* ignore */ }
  });
  source.onerror = () => handlers.onError?.();
  return () => source.close();
}

// ---------------------------------------------------------------------------
// Wire shapes — mirror services/api admin contracts
// ---------------------------------------------------------------------------

export type AgentState = 'queued' | 'thinking' | 'sending' | 'receiving' | 'done' | 'error' | 'idle';

export interface AgentActivityFrame { runId: string; system: string; agent: string; state: AgentState; peer?: string; detail?: string; durationMs?: number; at: number; }
export interface AgentRunFrame { phase: 'start' | 'end'; runId: string; system: string; trigger?: string; symbol?: string; status?: 'ok' | 'error'; surfaced?: boolean; confidence?: number; durationMs?: number; at: number; }
export interface AiCallFrame { system: string; agent: string; provider: string; model: string; latencyMs: number; costUsd: number; status: string; }
export interface AgentNode { name: string; label: string; role: string; state: AgentState; peer: string | null; detail: string | null; lastSeen: string | null; transitions24h: number; }
export interface Overview { windowHours: number; api: { total: number; errors: number; errorRate: number; avgLatencyMs: number }; ai: { calls: number; errors: number; costUsd: number; promptTokens: number; completionTokens: number }; agents: { runs: number; surfaced: number; silentRate: number }; orders: { total: number; rejected: number; trades: number }; users: { total: number; new: number }; }
export interface ApiCallRow { id: string; requestId: string; method: string; path: string; statusCode: number; durationMs: number; userId: string | null; ip: string | null; error: string | null; createdAt: string; user: { email: string } | null; }
export interface AiCallRow { id: string; requestId: string | null; system: string; agent: string; provider: string; model: string; tier: string | null; promptTokens: number; completionTokens: number; costUsd: number; latencyMs: number; status: string; error: string | null; createdAt: string; }
export interface AgentSummaryRow { system: string; agent: string; calls: number; costUsd: number; promptTokens: number; completionTokens: number; avgLatencyMs: number; maxLatencyMs: number; failures: number; }
/** One AgentActivity row, as `GET /admin/agents/runs/:runId` returns it. */
export interface AgentActivityRow { id: string; runId: string; system: string; agent: string; state: AgentState; peer: string | null; detail: string | null; durationMs: number | null; createdAt: string; }
export interface RunActivity { run: RunRow | null; activity: AgentActivityRow[]; aiCalls: unknown[]; }
/** One end-of-session review written by the daily learning cycle. */
export interface LearningCycleRow { id: string; sessionDate: string; profileId: string; agent: string; tradesAnalysed: number; wins: number; losses: number; rejectedSetups: number; createdAt: string; }
export interface LearningImprovementRow { id: string; status: string; profileId: string; createdAt: string; [key: string]: unknown; }
export interface RunRow { runId: string; system: string; trigger: string; symbol: string | null; status: string; surfaced: boolean; confidence: number | null; agentsRan: string[]; durationMs: number | null; startedAt: string; error: string | null; }
// ---- Agent Trading Laboratory (Phase 0) ------------------------------------
// Every shape here is a READ. There is no command type because Phase 0 has no
// command surface — the Lab observes and records; Phase 1 adds typed commands.
export type LabState = 'RUNNING' | 'WAITING' | 'STOPPED';
export type LabEventKind =
  | 'LAB_STARTED' | 'LAB_STOPPED' | 'HEALTH_DEGRADED' | 'HEALTH_RECOVERED'
  | 'SESSION_OPENED' | 'SESSION_CLOSED' | 'OBSERVING' | 'OBSERVATION_SKIPPED'
  | 'SETUP_CANDIDATE' | 'SETUP_REJECTED' | 'STRATEGY_SELECTED' | 'TRADE_PROPOSAL'
  | 'RISK_ASSESSMENT' | 'EXECUTION_RESULT' | 'SETUP_WEAKENING' | 'SETUP_INVALIDATED'
  | 'TRADE_OUTCOME' | 'POST_TRADE_ANALYSIS' | 'LEARNING_CANDIDATE'
  | 'KILL_SWITCH' | 'COMMAND_ACCEPTED' | 'COMMAND_REJECTED';

export interface LabDependency { name: string; status: 'ok' | 'degraded' | 'unavailable'; detail: string; latencyMs?: number }
export interface LabHealth {
  state: LabState;
  canObserve: boolean;
  /** False for the whole of Phase 0 — there is no execution path yet. */
  canExecute: boolean;
  dependencies: LabDependency[];
  session: { open: boolean; reason: string };
  blockedBy: string[];
  checkedAt: string;
}
export interface LabProfileRow {
  id: string; name: string; symbol: string; agent: string;
  strategyId: string | null; strategyName: string | null;
  minConfidence: number; labTimeframe: string | null;
  /** The ORDER-PLACING switch, distinct from lab observation. */
  enabled: boolean; environment: string; accountScope: string;
}
export interface LabEventRow {
  id: string; kind: LabEventKind; severity: 'INFO' | 'WARN' | 'ERROR';
  at: string; recordedAt: string;
  symbol: string | null; timeframe: string | null;
  actor: string; summary: string;
  detail: Record<string, unknown> | null;
  dataAvailability: {
    sources?: { name: string; status: string; detail: string }[];
    barAgeSeconds?: number | null; absent?: string[];
    sufficient?: boolean; insufficientReason?: string | null;
  } | null;
  profileId: string | null;
  profile: { id: string; name: string; symbol: string } | null;
}
export interface LabEventSummaryRow { kind: LabEventKind; count: number; lastAt: string | null }

export interface OrderRow { id: string; status: string; side: string; type: string; quantity: number; filledQuantity: number; price: string | null; avgFillPrice: string | null; rejectReason: string | null; placedAt: string; user: { id: string; email: string } | null; instrument: { symbol: string; displayName: string; type: string } | null; executionIntentId: string | null; executionIntent: OrderExecutionIntent | null; exitOfIntentId: string | null; exitOfIntent: OrderExitOfIntent | null; }

// ---- Sentinel paper execution ---------------------------------------------
// `executionIntent` is non-null on exactly the orders the execution loop
// produced. Its presence — not the account's email, not a naming convention —
// is what makes an order agent-generated.
export interface OrderExecutionIntent { id: string; agent: string; symbol: string; optionType: string; bias: string; strike: string; confidence: number; status: string; environment: string; strategyName: string | null; profile: { name: string }; outcome: { result: string; realizedPnl: string } | null; }
/**
 * Set on an order that CLOSED an agent position — the square-off's link back to
 * the decision it ended. An order carries one or the other, never both: the
 * entry link is @unique upstream and holds the submission, so the exit needs
 * its own column. Without reading this the console filed every agent exit as a
 * human's order.
 */
export interface OrderExitOfIntent { id: string; agent: string; symbol: string; optionType: string; strike: string; status: string; environment: string; profile: { name: string }; }
export type ExecutionAccountScope = 'SYSTEM_PAPER' | 'USER_PAPER';
export interface ExecutionProfileAccount { id: string; email: string; agentPaperTradingEnabled: boolean; agentPaperTradingEnabledAt: string | null; agentPaperTradingGrantedBy: string | null; }
export interface ExecutionProfileRow { id: string; name: string; agent: string; symbol: string; strategyId: string | null; strategyName: string | null; environment: string; accountScope: ExecutionAccountScope; enabled: boolean; account: ExecutionProfileAccount; wallet: { startingBalance: number; cashBalance: number; marginUsed: number; realizedPnl: number } | null; policy: { lots: number; productType: string; orderType: string; minConfidence: number; maxOpenPositions: number; maxOrdersPerDay: number; maxLossPerDay: number; squareOffMinute: number }; openPositions: number; intentsToday: number; intentsTotal: number; }
/** A TradeW account a USER_PAPER profile may target. Carries no credential. */
export interface ExecutionAccountRow { id: string; email: string; country: string; createdAt: string; agentPaperTradingEnabled: boolean; agentPaperTradingEnabledAt: string | null; agentPaperTradingGrantedBy: string | null; wallet: { startingBalance: number; cashBalance: number; marginUsed: number; realizedPnl: number } | null; orders: number; positions: number; boundProfiles: number; }
export interface AccountCheck { id: string; label: string; passed: boolean; detail: string; }
export interface ExecutionAuthorization { profileId: string; profileName: string; authorized: boolean; checks: AccountCheck[]; reason: string | null; }
export interface ExecutionCandidateRow { role: 'ITM' | 'ATM' | 'OTM'; strike: number; tradable: boolean; selected: boolean; }
export interface ExecutionIntentRow { id: string; decidedAt: string; status: string; environment: string; profileName: string; agent: string; symbol: string; contractSymbol: string; optionType: string; bias: string; strike: number; side: string; quantity: number; confidence: number; strategyName: string | null; sentinelRunId: string | null; rejectReason: string | null; order: { id: string; status: string; filledQuantity: number; avgFillPrice: number | null; rejectReason: string | null } | null; outcome: { result: string; realizedPnl: number; exitReason: string; holdingSeconds: number | null } | null; candidates: ExecutionCandidateRow[]; }
/**
 * Whether the loop is TICKING, as opposed to whether a profile is ARMED.
 *
 * `ExecutionStats.enabledProfiles` is a database count and cannot answer this:
 * the switch that decides whether anything runs is an env var inside the API
 * process, so an armed profile reads identically whether the loop evaluates it
 * every minute or has never started. This is the process's own live state.
 */
export interface ExecutionLoopStatus { enabled: boolean; intervalMs: number | null; reconcileMs: number | null; manageMs: number | null; isEvaluateLeader: boolean; isReconcileLeader: boolean; isManageLeader: boolean; evaluating: boolean; reconciling: boolean; managing: boolean; startedAt: string | null; lastEvaluateAt: string | null; lastReconcileAt: string | null; lastManageAt: string | null; lastManage: { evaluated: number; held: number; trailed: number; exited: number; errors: number } | null; }

// ---- Watching the agents work (2026-08-30) --------------------------------

/**
 * One position under active management, as the two-second loop last saw it.
 *
 * `effectiveStop` is the level an exit will actually trigger on — the wider of
 * the initial stop and the trail — computed server-side so the console cannot
 * display a different number from the one the manager acts on.
 *
 * `profileEnabled` is here because a DISARMED profile still manages an open
 * position. Disarming stops entries; it does not abandon what is already open,
 * and an operator needs to be able to see that state rather than infer it.
 */
export interface LivePositionRow {
  positionId: string; intentId: string; profileName: string; agent: string; profileEnabled: boolean;
  symbol: string; contractSymbol: string; optionType: string; strike: number;
  state: 'OPEN' | 'EXITING' | 'CLOSED';
  strategyId: string | null; strategyName: string | null; strategyVersion: string | null;
  regime: string | null; indexDirection: string | null; confidence: number;
  quantity: number; entryPrice: number; entryAt: string;
  lastPrice: number | null; lastPriceAt: string | null; lastEvaluatedAt: string | null;
  stopPrice: number; targetPrice: number; trailPrice: number | null; trailSteps: number;
  effectiveStop: number; highWaterPrice: number; unrealizedPnl: number | null;
  exitReason: string | null; exitDetail: string | null;
  squareOffMinute: number; trailStepPoints: number;
  trailHistory: Array<{ from: number | null; to: number; at: string; reason: string }>;
}

/** What an agent decided on its last pass — including the passes that correctly did nothing. */
export interface AgentDecision { at: string; outcome: string; verdict: string | null; reason: string; checks: Array<{ id: string; label: string; passed: boolean; detail: string }>; }
export type AgentRow = ExecutionProfileRow & { lastDecision: AgentDecision | null };

/** One completed automated paper trade, in full. */
export interface JournalRow {
  id: string; intentId: string; agent: string; symbol: string;
  strategyId: string | null; strategyName: string | null; strategyVersion: string | null; regime: string | null;
  contractSymbol: string; optionType: string; strike: number; quantity: number;
  indexDirection: string | null; confidence: number;
  entryAt: string; exitAt: string | null; entryPrice: number; exitPrice: number | null;
  initialStop: number | null; initialTarget: number | null; finalTrail: number | null;
  trailHistory: unknown; exitReason: string; exitDetail: string | null; holdingSeconds: number | null;
  realizedPnl: number; charges: number; rMultiple: number | null; result: string;
  riskBudget: number | null; allocatedCapital: number | null;
  calibrationKey: string | null; calibrationVersion: number | null;
  evidence: unknown; confirmations: unknown; dataQuality: unknown; fillModel: unknown; riskPlan: unknown;
  rationale: string[];
}

/**
 * What one (agent, symbol, strategy, version, regime) bucket has learned.
 *
 * `confidenceAdjustment` is added to that bucket's ENTRY FLOOR, never to a
 * confidence score, and the server clamps the result at the platform's 70. So
 * a positive number makes this bucket harder to trade and a negative one can
 * only ever relax a profile that asked for MORE than 70 back toward it.
 */
export interface CalibrationRow {
  key: string; agent: string; symbol: string; strategyId: string; strategyVersion: string; regime: string;
  trades: number; wins: number; losses: number; scratches: number;
  grossPnl: number; avgRMultiple: number | null; winRate: number | null;
  confidenceAdjustment: number; version: number;
  active: boolean; sampleFloor: number; lastUpdatedAt: string;
}
/** One reason today's decisions did not become orders, and how many times. */
export interface RejectionBucket { checkId: string | null; label: string; count: number; lastAt: string | null; lastReason: string | null; lastProfileName: string | null; }
export interface ExecutionRejections { hours: number; total: number; buckets: RejectionBucket[]; }

/** One gate the brain's execution path ran, in the order it ran. */
export interface GateCheck { id: string; passed: boolean; detail: string; }
/** One reason the brain's accepted candidates did not become orders. */
/**
 * Which of the three look-alike feed faults is in force.
 *
 * `unreachable` is the bridge process itself; `disconnected` is the bridge
 * answering that its Dhan socket is down; `silent` is a connected socket with
 * nothing coming down it. They need three different actions.
 */
export interface RuntimeRunRead {
  bootId: string;
  startedAt: string;
  /**
   * `no-stop-recorded` is NOT a crash. The launcher stops the API with
   * `taskkill /F`, which delivers no signal, so this is what an ordinary
   * restart looks like on the owner's machine.
   */
  ending: { kind: 'running' | 'stopped-cleanly' | 'no-stop-recorded'; at?: string; lastSeenAt?: string | null };
  offForMsBefore: number | null;
  loops: Record<string, boolean>;
  version: string | null;
  pid: number | null;
}

export interface RuntimeStatus {
  bootId: string;
  startedAt: string | null;
  previousRunLastSeenAt: string | null;
  runs: RuntimeRunRead[];
  now: string;
}

export type FeedHealth = 'ticking' | 'silent' | 'disconnected' | 'unreachable';

export interface FeedHealthStatus {
  read: {
    health: FeedHealth; detail: string; ageMs: number | null; quotedAt: string | null;
    feedStatus: string | null; credentialSuspect: boolean; at: string;
  } | null;
  alerting: FeedHealth | null;
  alertingSince: string | null;
  watchMs: number;
  staleAlertMs: number;
  sessionOpen: boolean;
}

export interface BrainRefusalBucket { refusal: string | null; label: string; count: number; lastAt: string | null; lastDetail: string | null; symbols: string[]; }
/**
 * Why the BRAIN is not trading. Separate from `ExecutionRejections` because
 * there are two executors: that one reads Path A's tables, this one reads the
 * execution columns on `AutonomousCandidate`.
 */
export interface BrainExecutionSummary {
  hours: number; accepted: number; checked: number; executed: number; refused: number;
  buckets: BrainRefusalBucket[];
  lastTrace: { symbol: string; setupName: string; at: string; refusal: string | null; detail: string | null; checks: GateCheck[] } | null;
}
export interface ExecutionStats { enabledProfiles: number; byStatus: Array<{ status: string; count: number }>; bySymbol: Array<{ symbol: string; count: number }>; closed: number; wins: number; losses: number; scratches: number; winRate: number | null; realizedPnl: number; avgHoldingSeconds: number | null; }
export interface TraceStage { id: string; label: string; present: boolean; at: string | null; summary: string; detail?: Record<string, unknown>; }
export interface ExecutionTrace { intentId: string; orderId: string | null; status: string; environment: string; symbol: string; contractSymbol: string; agent: string; profileName: string; decidedAt: string; stages: TraceStage[]; }
export interface ExecutionRunResult { outcome: string; profileId: string; profileName: string; reason: string; intentId: string | null; orderId: string | null; verdict: string | null; checks: Array<{ id: string; label: string; passed: boolean; detail: string }>; }
export interface UserRow { id: string; email: string; country: string; experienceLevel: string | null; isAdmin: boolean; createdAt: string; _count: { orders: number; trades: number; notifications: number }; subscriptions: Array<{ status: string; planId: string; plan?: { code: string; name: string } }>; }
/** `userAgent` and `metadata` were always on the wire — `AdminService.auditEvents`
 *  selects the whole row — but were undeclared here, so the Audit page could not
 *  render what an action was done TO without appearing to invent it. */
export interface AuditRow { id: string; eventType: string; userId: string | null; ip: string | null; userAgent: string | null; metadata: Record<string, unknown> | null; createdAt: string; user: { email: string } | null; }
export interface HealthReport { services: Array<{ name: string; status: 'up' | 'down'; latencyMs: number; error?: string }>; serverErrorsLast5m: number; oldestPendingOrder: { id: string; createdAt: string } | null; uptimeSeconds: number; memoryMb: number; nodeVersion: string; checkedAt: string; }
export interface RouteStatRow { method: string; path: string; count: number; avgMs: number; maxMs: number; errors: number; }
export interface AiModelRow { provider: string; model: string; calls: number; costUsd: number; promptTokens: number; completionTokens: number; avgLatencyMs: number; failures: number; }
export interface PulseRow { bucket: string; total: number; errors: number; avgMs: number; }
export interface DomainRow { domain: string; percepts: number; meanSalience: number; lastAt: string | null; perHour: number; }
export interface TimeseriesRow { bucket: string; ok?: number; client?: number; server?: number; avgMs?: number; calls?: number; cost?: number; tokens?: number; }
export type PerceptDomain = 'market' | 'application' | 'assistant' | 'learning' | 'platform';
export type NeuralLayerId = 'L1_PERCEPTION' | 'L2_ENCODING' | 'L3_ASSOCIATION' | 'L4_CONSOLIDATION';
export type PerceptorStatus = 'healthy' | 'stale' | 'failing' | 'quarantined' | 'disabled';
export interface PerceptorHealthRow { perceptorId: string; status: PerceptorStatus; lastSensedAt: string | null; lastPerceptAt: string | null; consecutiveFailures: number; lastError: string | null; perceptsLastPass: number; meanSalience: number; totalPercepts: number; }
export interface PerceptorRow { id: string; domain: PerceptDomain; label: string; description: string; cadence: 'event' | 'interval' | 'manual'; expectedIntervalMs?: number; emits: string[]; enabled: boolean; health: PerceptorHealthRow | null; }
export interface LayerRow { id: NeuralLayerId; index: number; label: string; description: string; passes: number; inputs: number; outputs: number; ratio: number; }
export interface CognitionOverview { enabled: boolean; isLeader: boolean; passIntervalMs: number; at: string; layers: LayerRow[]; perceptors: PerceptorHealthRow[]; synapses: { total: number; proven: number; unproven: number; meanWeight: number; totalActivations: number; totalReinforcements: number; pendingTraces: number; }; }
export interface EpisodeRow { id: string; episodeId: string; domain: string | null; trigger: string; status: 'running' | 'ok' | 'degraded' | 'error'; perceptCount: number; gatedCount: number; collapsedCount: number; hypothesisCount: number; promotedCount: number; proposalCount: number; layerTimings: Record<string, number> | null; error: string | null; reward: number | null; rewardReason: string | null; scoredAt: string | null; startedAt: string; finishedAt: string | null; }
export interface PerceptRow { id: string; perceptorId: string; domain: PerceptDomain; kind: string; subjectType: string; subjectId: string; observedAt: string; salience: number; confidence: number; features: Record<string, number>; summary: string; tags: string[]; occurrences: number; episodeId: string; createdAt: string; }
export interface SynapseRow { id: string; layer: NeuralLayerId; source: string; target: string; weight: number; activations: number; reinforcements: number; meanReward: number; lastActivatedAt: string | null; lastReinforcedAt: string | null; }
export interface ProposalRow { id: string; episodeId: string; domain: PerceptDomain; kind: 'investigate' | 'tune' | 'learn' | 'notify'; title: string; rationale: string; confidence: number; perceptIds: string[]; status: 'pending' | 'accepted' | 'dismissed' | 'done'; resolvedBy: string | null; resolution: string | null; resolvedAt: string | null; createdAt: string; }
export type ActivityEvent = import('./knowledge').ActivityEvent;

function qs(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '' && !Number.isNaN(value)) search.set(key, String(value));
  }
  return search.toString();
}

export interface EmailTemplateRow {
  key: string;
  version: number;
  name: string;
  description: string;
  placeholders: string[];
  last7Days: Record<string, number>;
}
export interface EmailPreview {
  key: string;
  version: number;
  subject: string;
  html: string;
  text: string;
}
export interface EmailDeliveryRow {
  id: string;
  templateKey: string;
  templateVersion: number;
  status: string;
  provider: string;
  attempts: number;
  lastError: string | null;
  isTest: boolean;
  createdAt: string;
  toAddress: string;
}

export interface AdminBillingOrderRow {
  id: string;
  userId: string;
  itemId: string;
  kind: string;
  status: string;
  currency: string;
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
  refundedMinor: number;
  stripePaymentIntentId: string | null;
  stripeInvoiceId: string | null;
  hostedInvoiceUrl: string | null;
  failureReason: string | null;
  paidAt: string | null;
  createdAt: string;
  user: { id: string; email: string };
}
export interface AdminWebhookRow {
  id: string;
  eventId: string;
  type: string;
  livemode: boolean;
  status: string;
  attempts: number;
  lastError: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export const admin = {
  emailTemplates: () => adminApi<{ templates: EmailTemplateRow[] }>('/email-templates'),
  emailPreview: (key: string, vars?: Record<string, string>) =>
    adminApi<EmailPreview>(`/email-templates/${encodeURIComponent(key)}/preview`, { method: 'POST', body: JSON.stringify({ vars }) }),
  emailTestSend: (key: string) =>
    adminApi<{ to: string; status: string; attempts: number; error: string | null }>(
      `/email-templates/${encodeURIComponent(key)}/test-send`,
      { method: 'POST', body: '{}' },
    ),
  emailDeliveries: () => adminApi<{ deliveries: EmailDeliveryRow[] }>('/email-templates/deliveries/recent'),
  overview: (hours = 24) => adminApi<Overview>(`/overview?hours=${hours}`),
  health: () => adminApi<HealthReport>('/health'),
  apiCalls: (q: Record<string, string | number | undefined> = {}) => adminApi<ApiCallRow[]>(`/api-calls?${qs(q)}`),
  apiTimeseries: (hours = 24) => adminApi<TimeseriesRow[]>(`/api-calls/timeseries?hours=${hours}`),
  routeStats: (hours = 24) => adminApi<RouteStatRow[]>(`/api-calls/routes?hours=${hours}`),
  aiCalls: (q: Record<string, string | number | undefined> = {}) => adminApi<AiCallRow[]>(`/ai/calls?${qs(q)}`),
  aiByAgent: (hours = 24) => adminApi<AgentSummaryRow[]>(`/ai/by-agent?hours=${hours}`),
  aiByModel: (hours = 24) => adminApi<AiModelRow[]>(`/ai/by-model?hours=${hours}`),
  aiTimeseries: (hours = 24) => adminApi<TimeseriesRow[]>(`/ai/timeseries?hours=${hours}`),
  apiPulse: (minutes = 30) => adminApi<PulseRow[]>(`/api-calls/pulse?minutes=${minutes}`),
  agentStates: (system = 'sentinel') => adminApi<AgentNode[]>(`/agents/states?system=${system}`),
  runs: (q: Record<string, string | number | undefined> = {}) => adminApi<RunRow[]>(`/agents/runs?${qs(q)}`),
  run: (runId: string) => adminApi<RunActivity>(`/agents/runs/${encodeURIComponent(runId)}`),
  orders: (q: Record<string, string | number | undefined> = {}) => adminApi<OrderRow[]>(`/orders?${qs(q)}`),
  orderStats: (hours = 24) => adminApi<{ byStatus: Array<{ status: string; count: number }>; bySide: Array<{ side: string; count: number }>; trades: number }>(`/orders/stats?hours=${hours}`),
  trades: (limit = 100, hours = 24) => adminApi(`/trades?limit=${limit}&hours=${hours}`),
  users: (q: Record<string, string | number | undefined> = {}) => adminApi<UserRow[]>(`/users?${qs(q)}`),
  audit: (q: Record<string, string | number | undefined> = {}) => adminApi<AuditRow[]>(`/audit?${qs(q)}`),
  setAdmin: (email: string, isAdmin: boolean) => adminApi('/users/set-admin', { method: 'POST', body: JSON.stringify({ email, isAdmin }) }),
  lab: {
    health: () => adminApi<LabHealth>('/lab/health'),
    profiles: () => adminApi<LabProfileRow[]>('/lab/profiles'),
    events: (q: Record<string, string | number | undefined> = {}) =>
      adminApi<{ total: number; limit: number; rows: LabEventRow[] }>(`/lab/events?${qs(q)}`),
    summary: (hours = 24) => adminApi<LabEventSummaryRow[]>(`/lab/events/summary?hours=${hours}`),
    // Runs the SAME pass the timer runs, subject to the same health gate.
    tick: () => adminApi<LabHealth>('/lab/tick'),
  },
  execution: {
    profiles: () => adminApi<ExecutionProfileRow[]>('/execution/profiles'),
    intents: (q: Record<string, string | number | undefined> = {}) => adminApi<ExecutionIntentRow[]>(`/execution/intents?${qs(q)}`),
    stats: (hours = 24) => adminApi<ExecutionStats>(`/execution/stats?hours=${hours}`),
    status: () => adminApi<ExecutionLoopStatus>('/execution/status'),
    rejections: (hours = 24) => adminApi<ExecutionRejections>(`/execution/rejections?hours=${hours}`),
    // Path B. `rejections` above is Path A only — see the route's own comment.
    brainRefusals: (hours = 24) => adminApi<BrainExecutionSummary>(`/execution/brain-refusals?hours=${hours}`),
    feedHealth: () => adminApi<FeedHealthStatus>('/execution/feed-health'),
    runtime: () => adminApi<RuntimeStatus>('/execution/runtime'),
    trace: (intentId: string) => adminApi<ExecutionTrace>(`/execution/trace/${encodeURIComponent(intentId)}`),
    traceByOrder: (orderId: string) => adminApi<ExecutionTrace>(`/execution/trace-by-order/${encodeURIComponent(orderId)}`),
    setEnabled: (id: string, enabled: boolean) => adminApi(`/execution/profiles/${encodeURIComponent(id)}/enabled`, { method: 'POST', body: JSON.stringify({ enabled }) }),
    run: (id: string) => adminApi<ExecutionRunResult>(`/execution/profiles/${encodeURIComponent(id)}/run`, { method: 'POST', body: '{}' }),
    // ---- Account binding. No endpoint here sends or receives a credential.
    accounts: (q?: string) => adminApi<ExecutionAccountRow[]>(`/execution/accounts?${qs({ q, limit: 100 })}`),
    setAgentTrading: (userId: string, enabled: boolean) => adminApi<ExecutionAccountRow>(`/execution/accounts/${encodeURIComponent(userId)}/agent-trading`, { method: 'POST', body: JSON.stringify({ enabled }) }),
    upsertProfile: (body: Record<string, unknown>) => adminApi(`/execution/profiles`, { method: 'POST', body: JSON.stringify(body) }),
    authorization: (id: string) => adminApi<ExecutionAuthorization>(`/execution/profiles/${encodeURIComponent(id)}/authorization`),
    // ---- Watching the agents work. All read-only; none of these can change
    // what they are watching.
    positions: () => adminApi<LivePositionRow[]>('/execution/positions'),
    agents: () => adminApi<AgentRow[]>('/execution/agents'),
    journal: (q: Record<string, string | number | undefined> = {}) => adminApi<JournalRow[]>(`/execution/journal?${qs(q)}`),
    calibration: () => adminApi<CalibrationRow[]>('/execution/calibration'),
    // The end-of-session learning pipeline, read-only. Promotion stays on the
    // Execution page as the operator act it is; nothing here can change it.
    learningCycles: (limit = 30) => adminApi<LearningCycleRow[]>(`/execution/learning/cycles?limit=${limit}`),
    learningImprovements: (limit = 50) => adminApi<LearningImprovementRow[]>(`/execution/learning/improvements?limit=${limit}`),
  },
  cognition: {
    overview: () => adminApi<CognitionOverview>('/cognition/overview'),
    perceptors: () => adminApi<PerceptorRow[]>('/cognition/perceptors'),
    domains: (hours = 24) => adminApi<DomainRow[]>(`/cognition/domains?hours=${hours}`),
    episodes: (q: Record<string, string | number | undefined> = {}) => adminApi<EpisodeRow[]>(`/cognition/episodes?${qs(q)}`),
    episode: (episodeId: string) => adminApi<{ episode: EpisodeRow | null; percepts: PerceptRow[]; proposals: ProposalRow[] }>(`/cognition/episodes/${encodeURIComponent(episodeId)}`),
    percepts: (q: Record<string, string | number | undefined> = {}) => adminApi<PerceptRow[]>(`/cognition/percepts?${qs(q)}`),
    synapses: (q: Record<string, string | number | undefined> = {}) => adminApi<SynapseRow[]>(`/cognition/synapses?${qs(q)}`),
    proposals: (q: Record<string, string | number | undefined> = {}) => adminApi<ProposalRow[]>(`/cognition/proposals?${qs(q)}`),
    setPerceptorEnabled: (id: string, enabled: boolean) => adminApi(`/cognition/perceptors/${encodeURIComponent(id)}/enabled`, { method: 'POST', body: JSON.stringify({ enabled }) }),
    resolveProposal: (id: string, status: 'accepted' | 'dismissed' | 'done', resolution?: string) => adminApi(`/cognition/proposals/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify({ status, resolution }) }),
    run: (domain?: PerceptDomain) => adminApi<EpisodeRow>('/cognition/run', { method: 'POST', body: JSON.stringify(domain ? { domain } : {}) }),
  },
  billing: {
    orders: (q: Record<string, string | number | undefined> = {}) =>
      adminApi<{ orders: AdminBillingOrderRow[] }>(`/billing/orders?${qs(q)}`),
    refund: (orderId: string, body: { amountMinor?: number; reason?: string } = {}) =>
      adminApi<{ refundId: string; status: string; amount: number; currency: string }>(
        `/billing/orders/${encodeURIComponent(orderId)}/refund`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    webhooks: (q: Record<string, string | number | undefined> = {}) =>
      adminApi<{ events: AdminWebhookRow[] }>(`/billing/webhooks?${qs(q)}`),
    retryWebhook: (eventId: string) =>
      adminApi<{ eventId: string; status: string }>(
        `/billing/webhooks/${encodeURIComponent(eventId)}/retry`,
        { method: 'POST', body: '{}' },
      ),
  },
  notifications: {
    broadcast: (body: { title: string; body: string; sendEmail?: boolean }) =>
      adminApi<{ created: number; emailed?: number }>('/notifications/broadcast', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    cleanup: () => adminApi<{ deletedNotifications: number; deletedEmailLogs: number }>('/notifications/cleanup', { method: 'POST', body: '{}' }),
  },
};
