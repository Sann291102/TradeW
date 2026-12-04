import {
  BadGatewayException,
  GatewayTimeoutException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SentinelEventDispatcher } from './sentinel-event-dispatcher.service';

/**
 * Why a Sentinel call failed, in a form a screen can branch on.
 *
 * ## The fault these exist to prevent
 *
 * Every failure here used to reach the browser as a status code and a
 * sentence. The workspace had to guess which was which, and it guessed by
 * status: anything that was not a 429 became "Sentinel service not
 * connected", with advice to check that services/sentinel was running on port
 * 4010. For a 503 that is precisely backwards. A 503 is Sentinel ANSWERING —
 * at length, with a three-clause account of what its live feed said and what
 * its stored history held. The card told the reader to go and check the one
 * component that had just demonstrated it was working, and buried the real
 * fault in a parenthesis.
 *
 * Status alone cannot carry this, and not only through carelessness: 503 is
 * also what `sentinel-py.service.ts` returns when the STRATEGY service cannot
 * be reached, which is a genuine connection failure of a different process.
 * One status, two opposite meanings. So the reason is named explicitly.
 *
 * Mirrored by `SENTINEL_FAULT_CODES` in
 * `apps/web/src/lib/sentinel/faults.ts`, which is the only consumer. They are
 * plain string literals on both sides because services/api does not depend on
 * `@tradew/types`, and adding a package dependency to share four words would
 * cost more than it saves.
 */

/** Sentinel ran, reached for its sources, and had nothing real to serve. */
export const SENTINEL_NO_MARKET_DATA = 'NO_MARKET_DATA';

/** Nothing answered on port 4010 — refused, or silent past the timeout. */
export const SENTINEL_UNREACHABLE = 'SENTINEL_UNREACHABLE';

/** Sentinel answered, with a status of its own that this service cannot interpret. */
export const SENTINEL_ANSWERED_WITH_ERROR = 'SENTINEL_ANSWERED_WITH_ERROR';

/** What a 503 from services/sentinel carries. Every field is optional: an
 *  older build of that service sends prose and nothing else. */
export interface SentinelErrorBody {
  message?: string;
  code?: string;
  needsOperator?: boolean;
}

/**
 * Turn Sentinel's 503 into the body this API sends on.
 *
 * Separated from the request path because it is the whole contract the
 * workspace's copy depends on, and because the failure it guards is silent:
 * if the code is dropped here, the browser falls back to wording that is
 * merely vague rather than wrong, and nothing fails anywhere. The screen just
 * stops naming the fault, which is the condition this work exists to end.
 *
 * `NO_MARKET_DATA` is assumed when Sentinel sent no code of its own, because
 * reaching this line already means Sentinel answered 503 — and 503 is the
 * status it uses for exactly one thing. That keeps a Sentinel build older than
 * this change working against a newer API.
 */
/**
 * Sentinel answered with a status this service cannot interpret.
 *
 * Coded for the same reason the 503 is: without it the browser cannot tell
 * this from a Sentinel that never answered, and the copy that guessed between
 * them guessed wrong.
 */
export function sentinelAnsweredWithError(status: number) {
  return {
    statusCode: 502,
    message: `Sentinel service error: ${status}`,
    code: SENTINEL_ANSWERED_WITH_ERROR,
  };
}

export function relayNoMarketData(detail: SentinelErrorBody | null) {
  return {
    statusCode: 503,
    message: detail?.message || 'Sentinel has no real market data available.',
    code: detail?.code ?? SENTINEL_NO_MARKET_DATA,
    needsOperator: detail?.needsOperator === true,
  };
}

/**
 * services/api side of Sentinel — the ONLY caller of the internal Sentinel
 * service (single public ingress, ARCHITECTURE.md §1).
 *
 * Data boundary: Sentinel never queries trading tables. This service reads
 * the user's own recent trades/positions here (tables services/api owns) and
 * passes summaries along with each observe call.
 */
@Injectable()
export class SentinelApiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventDispatcher: SentinelEventDispatcher,
  ) {}

  private get baseUrl(): string {
    return (process.env.SENTINEL_SERVICE_URL ?? 'http://localhost:4010').replace(/\/$/, '');
  }

  private get headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-service-token': process.env.SENTINEL_SERVICE_TOKEN ?? '',
    };
  }

  /**
   * Ceiling on one api→sentinel call.
   *
   * ── WHY THIS EXISTS ───────────────────────────────────────────────────────
   *
   * Every hop here was a bare `fetch` with no `AbortSignal`, so a slow or hung
   * Sentinel held an API worker and a socket for as long as it liked. Measured
   * 2026-08-17: `/sentinel/observe` p50 2,178 ms, p95 7,703 ms, max **54,984 ms**
   * — nothing in the chain enforced a limit, at any tier.
   *
   * That is a resource-exhaustion path rather than a latency annoyance. Every
   * open workspace polls `/observe` on a 10–30 s cadence, so if observations
   * start taking longer than the poll interval, in-flight requests accumulate
   * instead of draining: each new poll adds a worker and a socket that the
   * previous one has not released. The service does not slow down gracefully, it
   * runs out of capacity — and the more users are connected, the sooner.
   *
   * Deliberately shorter than the browser's own patience (see
   * `retryPolicy.ts`), so the failure is diagnosed HERE, as a named 504 from a
   * known hop, rather than as an ambiguous client-side timeout that could mean
   * any component in the chain.
   */
  private get timeoutMs(): number {
    return Number(process.env.SENTINEL_SERVICE_TIMEOUT_MS ?? 20_000);
  }

  /**
   * `fetch` with a ceiling, and a timeout reported as what it is.
   *
   * `GatewayTimeoutException` (504), not 502: the request was delivered and
   * Sentinel simply did not finish in time. The browser's retry policy already
   * treats 504 as transient and backs off, so a slow observation self-heals
   * instead of latching an error card.
   */
  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      const name = (err as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new GatewayTimeoutException({
          statusCode: 504,
          message: `Sentinel did not answer within ${this.timeoutMs}ms`,
          code: SENTINEL_UNREACHABLE,
        });
      }
      throw new BadGatewayException({
        statusCode: 502,
        message: `Sentinel service unreachable: ${(err as Error).message}`,
        code: SENTINEL_UNREACHABLE,
      });
    }
  }

  async observe(
    userId: string,
    symbol?: string,
    context?: string,
    clientSupplied?: { clientTrades?: unknown[]; clientPositions?: unknown[] },
    focus?: {
      strategyMode?: 'auto' | 'manual';
      selectedStrategyIds?: string[];
      selectedStrategyId?: string;
      confidenceThreshold?: number;
    },
  ) {
    // Demo/paper-account bridge (see SentinelController.observe): a client
    // that supplies its own recent trades/positions (apps/terminal's paper
    // simulator) is trusted for THIS request only — never persisted, never
    // treated as this user's real trading history elsewhere in the system.
    const useClientData = Array.isArray(clientSupplied?.clientTrades) || Array.isArray(clientSupplied?.clientPositions);

    let recentTrades: unknown[];
    let positions: unknown[];
    if (useClientData) {
      recentTrades = Array.isArray(clientSupplied?.clientTrades) ? clientSupplied!.clientTrades!.slice(0, 100) : [];
      positions = Array.isArray(clientSupplied?.clientPositions) ? clientSupplied!.clientPositions! : [];
    } else {
      const since = new Date(Date.now() - 24 * 3_600_000);
      const [trades, dbPositions] = await Promise.all([
        this.prisma.trade.findMany({
          where: { userId, executedAt: { gte: since } },
          include: { instrument: { select: { symbol: true } } },
          orderBy: { executedAt: 'desc' },
          take: 100,
        }),
        this.prisma.position.findMany({
          where: { userId },
          include: { instrument: { select: { symbol: true } } },
        }),
      ]);
      recentTrades = trades.map((t) => ({
        id: t.id,
        symbol: t.instrument.symbol,
        side: t.side,
        quantity: t.quantity,
        fillPrice: Number(t.fillPrice),
        createdAt: t.executedAt.toISOString(),
      }));
      positions = dbPositions.map((p) => ({
        symbol: p.instrument.symbol,
        quantity: p.quantity,
        avgPrice: Number(p.avgPrice),
        realizedPnl: Number(p.realizedPnl),
      }));
    }

    // Sentinel's Risk Intelligence engine scores position risk from real
    // margin utilisation (Master Plan Module 6, factor 3). The paper wallet is
    // the account of record here; when it doesn't exist yet the field is
    // omitted and the engine reports the factor as unmeasured rather than
    // assuming a number.
    const account = await this.accountSummary(userId);

    const body = {
      userId,
      symbol,
      context,
      recentTrades,
      positions,
      account,
      // Phase 3 strategy focus — only forwarded when supplied so the default
      // (auto mode, service-default threshold) is untouched for existing callers.
      strategyMode: focus?.strategyMode,
      selectedStrategyIds: focus?.selectedStrategyIds,
      selectedStrategyId: focus?.selectedStrategyId,
      confidenceThreshold: focus?.confidenceThreshold,
    };

    const res = await this.fetchWithTimeout(`${this.baseUrl}/observe`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      // 503 from Sentinel means "no real market data for this symbol". Pass it
      // through with its own message rather than flattening every failure into
      // a bare status code — the workspace states the actual fault to the user.
      //
      // The CODE is relayed with it, and that is the part that matters. With
      // only a status to go on, the workspace could not tell this apart from
      // "Sentinel is not answering" and said the latter: it told the operator
      // to check port 4010 while printing, underneath, Sentinel's own detailed
      // account of why its data sources had nothing. Sentinel is the only
      // service that can report this, so it is the only one that can name it.
      if (res.status === 503) {
        const detail = (await res.json().catch(() => null)) as SentinelErrorBody | null;
        throw new ServiceUnavailableException(relayNoMarketData(detail));
      }
      // Sentinel ANSWERED, with a status of its own. That is not the same as
      // Sentinel being unreachable, and must not be reported as if it were.
      throw new BadGatewayException(sentinelAnsweredWithError(res.status));
    }
    const observation = await res.json();

    // Durable delivery of whatever this observation produced. Fire-and-forget,
    // modelled on the `audit()` / login-email pattern already used here: the
    // observation is the product, a notification row is a consequence of it,
    // and awaiting the consequence would put a database write on the critical
    // path of a 45s poll from every open workspace. `dispatch` never rejects,
    // so the `catch` is belt-and-braces against an unhandled rejection warning
    // rather than an expected path.
    void this.eventDispatcher.dispatch(userId, observation).catch(() => undefined);

    return observation;
  }

  /**
   * Margin/sizing context for Sentinel's Position Risk factor. Returns
   * undefined rather than zeros when there is no wallet — a fabricated
   * "0% utilised" would read as a low-risk account instead of an unknown one.
   */
  private async accountSummary(userId: string) {
    try {
      const wallet = await this.prisma.paperWallet.findUnique({ where: { userId } });
      if (!wallet) return undefined;
      return {
        marginUsed: Number(wallet.marginUsed),
        marginAvailable: Number(wallet.cashBalance),
        totalCapital: Number(wallet.startingBalance),
      };
    } catch {
      // Sentinel degrades this factor cleanly; never fail an observation over it.
      return undefined;
    }
  }

  /** Module 8 — the running session narrative for the active symbol. */
  async timeline(userId: string, symbol: string, since?: string) {
    const query = new URLSearchParams({ userId, symbol });
    if (since) query.set('since', since);
    return this.get(`/timeline?${query.toString()}`);
  }

  /** Module 11 — end-of-day review of the session Sentinel narrated. */
  async marketCloseReview(userId: string, symbol: string) {
    const since = new Date(Date.now() - 24 * 3_600_000);
    const trades = await this.prisma.trade
      .findMany({
        where: { userId, executedAt: { gte: since } },
        include: { instrument: { select: { symbol: true } } },
        orderBy: { executedAt: 'desc' },
        take: 200,
      })
      .catch(() => []);

    return this.post('/market-close/review', {
      userId,
      symbol,
      recentTrades: trades.map((t) => ({
        id: t.id,
        symbol: t.instrument.symbol,
        side: t.side,
        quantity: t.quantity,
        fillPrice: Number(t.fillPrice),
        createdAt: t.executedAt.toISOString(),
      })),
    });
  }

  /** Module 2 — the trader's strategy handbook as Sentinel currently holds it. */
  async strategies() {
    return this.get('/strategies');
  }

  /** Phase 3 — the educational strategy registry that drives the UI selector. */
  async strategyRegistry(exposedOnly = true) {
    return this.get(`/learning/strategies?exposed=${exposedOnly ? 'true' : 'false'}`);
  }

  private async get(path: string) {
    const res = await this.fetchWithTimeout(`${this.baseUrl}${path}`, { headers: this.headers });
    if (!res.ok) throw new BadGatewayException(sentinelAnsweredWithError(res.status));
    return res.json();
  }

  private async post(path: string, body: unknown) {
    const res = await this.fetchWithTimeout(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new BadGatewayException(sentinelAnsweredWithError(res.status));
    return res.json();
  }

  /** Real Neural Brain explanation for a Sentinel observation/module — see services/sentinel's /explain. */
  async explain(userId: string, question: string, context?: string) {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/explain`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ userId, question, context }),
    });
    if (!res.ok) throw new BadGatewayException(sentinelAnsweredWithError(res.status));
    return res.json();
  }

  /** Knowledge Center — query surface over the Brain's accumulated memory. */
  async brainSearch(userId: string, query: string, namespace?: string, limit?: number) {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/brain/search`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ query, userId, namespace, limit }),
    });
    if (!res.ok) throw new BadGatewayException(sentinelAnsweredWithError(res.status));
    return res.json();
  }

  /** Strategy Intelligence Framework — cross-symbol historical base rate for a pattern. */
  async brainStrategy(pattern: string) {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/brain/strategy?pattern=${encodeURIComponent(pattern)}`, {
      headers: this.headers,
    });
    if (!res.ok) throw new BadGatewayException(sentinelAnsweredWithError(res.status));
    return res.json();
  }

  async observations(userId: string, limit = 50) {
    const res = await this.fetchWithTimeout(
      `${this.baseUrl}/observations?userId=${encodeURIComponent(userId)}&limit=${limit}`,
      { headers: this.headers },
    );
    if (!res.ok) throw new BadGatewayException(sentinelAnsweredWithError(res.status));
    return res.json();
  }

  /** Session Summary panel: trades today + flagged events, computed from api-owned data + the audit trail. */
  async sessionSummary(userId: string) {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const [tradesToday, positions] = await Promise.all([
      this.prisma.trade.count({ where: { userId, executedAt: { gte: dayStart } } }),
      this.prisma.position.findMany({ where: { userId }, select: { realizedPnl: true } }),
    ]);
    let flaggedEvents = 0;
    try {
      const feed = (await this.observations(userId, 200)) as { createdAt: string; surfaced: boolean }[];
      flaggedEvents = feed.filter((o) => o.surfaced && new Date(o.createdAt) >= dayStart).length;
    } catch {
      // sentinel down — summary still renders from api-owned data
    }
    return {
      tradesToday,
      flaggedEvents,
      realizedPnl: positions.reduce((s, p) => s + Number(p.realizedPnl), 0),
    };
  }

  // ------------------------------------------------------------ journal
  // JournalEntry is user-facing content owned by services/api.

  async listJournal(userId: string, limit = 50) {
    return this.prisma.journalEntry.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 200),
    });
  }

  async addJournal(userId: string, input: { content: string; mood?: string; tags?: string[] }) {
    return this.prisma.journalEntry.create({
      data: { userId, content: input.content, mood: input.mood ?? null, tags: input.tags ?? [] },
    });
  }
}
