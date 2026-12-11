import { API_URL, api, getToken } from './api';

/**
 * Paper Trading OMS client — talks to services/api's `/sim/*` routes (the
 * order engine built in Phase 1: order.service.ts, matching-engine.service.ts).
 * Every call is JWT-authenticated through the shared `api()` helper, which
 * attaches the bearer token and transparently refreshes it on a 401.
 */

export type OrderSide = 'BUY' | 'SELL';
/** SL/SL_M exist in the engine and are deliberately not surfaced in the
 *  order ticket yet — see OrdersPanel. */
export type OrderType = 'MARKET' | 'LIMIT' | 'SL' | 'SL_M';
export type OrderValidity = 'DAY' | 'IOC';
/** Wire values are unchanged; the UI labels MIS as "Intraday" and CNC/NRML
 *  as "Delivery" (see PRODUCT_TYPE_LABELS). */
export type ProductType = 'MIS' | 'CNC' | 'NRML';
export type OrderStatus =
  | 'PENDING'
  | 'OPEN'
  | 'TRIGGER_PENDING'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCELLED'
  | 'REJECTED'
  | 'EXPIRED';

/**
 * Who produced an order, derived server-side from the intent links on the row
 * (services/api/src/sim/order-attribution.ts). An agent's position is two orders
 * — the entry and the exit — and both are labelled AGENT so neither is mistaken
 * for a manual trade.
 */
export interface OrderAttribution {
  source: 'AGENT' | 'MANUAL';
  /** Sentinel agent identity, e.g. `sentinel-alpha`. Null for a manual order. */
  agent?: string | null;
  role?: 'ENTRY' | 'EXIT' | null;
  /** Why the agent exited (STOP, TARGET, TRAIL, SQUARE_OFF, EXPIRY…). Null for an entry. */
  exitReason?: string | null;
}

/** Wording for `exitReason`; unknown values are shown as sent, never hidden. */
export const AGENT_EXIT_REASON_LABELS: Record<string, string> = {
  STOP: 'Stop-loss',
  TARGET: 'Target hit',
  TRAIL: 'Trailing stop',
  INVALIDATED: 'Setup invalidated',
  SQUARE_OFF: 'Square-off',
  EMERGENCY: 'Emergency exit',
  EXPIRY: 'Expiry',
  MANUAL: 'Closed manually',
};

export interface PlaceOrderRequest {
  symbol: string;
  side: OrderSide;
  type: OrderType;
  quantity: number;
  productType?: ProductType;
  validity?: OrderValidity;
  price?: number;
  triggerPrice?: number;
}

export interface OrderDto extends OrderAttribution {
  id: string;
  symbol?: string;
  instrumentId: string;
  side: OrderSide;
  type: OrderType;
  validity: OrderValidity;
  productType: ProductType;
  status: OrderStatus;
  quantity: number;
  filledQuantity: number;
  price: string | null;
  triggerPrice: string | null;
  avgFillPrice: string | null;
  charges: string;
  rejectReason: string | null;
  placedAt: string;
  instrument?: { symbol: string; displayName: string; lotSize: number };
  /**
   * Set when an autonomous agent produced this order, never when a person did.
   *
   * `/sim/orders` has always returned both (they are plain scalars on the row);
   * they were simply absent from this type, so the app had the provenance on
   * the wire and no way to render it. `executionIntentId` marks the ENTRY,
   * `exitOfIntentId` the square-off that closed it — an agent exit carries only
   * the second, so anything deciding "is this the bot's?" must check both.
   */
  executionIntentId?: string | null;
  exitOfIntentId?: string | null;

  /**
   * The round trip this order is part of, summarised server-side from the
   * order's own fills (`sim/round-trip.ts`). A price alone cannot say whether
   * an order put money in or took it out; these say which.
   *
   * Absent (null) wherever the fills do not support the number: an order that
   * never filled has none of them, and an order that only opened a position
   * has no `exitPrice` or `realizedPnl` — it has not exited yet.
   */
  /** Where the position was entered: this order's fill on an entry, the
   *  price being closed against on an exit. */
  entryPrice?: number | null;
  /** This order's fill price, set only when the order closed something. */
  exitPrice?: number | null;
  /** Entry price × the quantity this row accounts for. `direction` says
   *  whether that is capital deployed (long) or credit received (short). */
  investedValue?: number | null;
  /** Gross of charges, matching Trade History and `Trade.realizedPnl`;
   *  `charges` is reported separately so nothing is deducted twice. */
  realizedPnl?: number | null;
  /** How much of the fill closed an existing position, and how much opened
   *  one. A close-and-flip fill does both. */
  closedQuantity?: number;
  openedQuantity?: number;
  direction?: 'LONG' | 'SHORT' | null;
}

export interface PositionDto {
  id: string;
  instrumentId: string;
  symbol: string;
  displayName: string;
  productType: ProductType;
  quantity: number;
  avgPrice: number;
  currentPrice: number;
  unrealizedPnl: number;
  realizedPnl: number;
  dailyPnl: number;
  /** `dailyPnl` without the realized term — how far this position's mark has
   *  moved since the session open. The portfolio summary sums this, never
   *  `dailyPnl`; see services/api/src/sim/daily-pnl.ts. */
  mtmChangeToday: number;
  mtm: number;
  positionValue: number;
  marginUsed: number;
  positionStatus: 'OPEN' | 'CLOSED';
  priceStatus: 'live' | 'stale';
}

/**
 * One executed fill, from GET /sim/trades. Decimal columns arrive as strings
 * over the wire (Prisma serialises Decimal that way) — callers must Number()
 * them rather than assuming a numeric type.
 */
export interface TradeDto extends OrderAttribution {
  id: string;
  orderId: string;
  instrumentId: string;
  side: OrderSide;
  quantity: number;
  fillPrice: string;
  charges: string;
  /** Set only when this fill closed or reduced a position; null when it opened one. */
  realizedPnl: string | null;
  executedAt: string;
  instrument?: { symbol: string; displayName: string; lotSize: number };
}

export interface PortfolioSummary {
  startingBalance: number;
  availableBalance: number;
  marginUsed: number;
  realizedPnl: number;
  unrealizedPnl: number;
  /** Today's P&L for the account, NET of `todaysCharges`. Not the sum of the
   *  open rows' own `dailyPnl`, which stay gross and cannot see a position
   *  opened and closed today — see services/api/src/sim/daily-pnl.ts. */
  dailyPnl: number;
  positionValue: number;
  netWorth: number;
  openPositionsCount: number;
  positionsUnrealizedPnl: number;
  holdingsUnrealizedPnl: number;
  holdingsValue: number;
  investedAmount: number;
  currentValue: number;
  /** Brokerage + statutory charges paid since the last reset. Deducted from
   *  cash but not from `realizedPnl`, which is gross — so this is the term
   *  that makes `startingBalance + overallPnl === netWorth` add up. */
  lifetimeCharges: number;
  /** The part of `lifetimeCharges` paid today — what `dailyPnl` has netted. */
  todaysCharges: number;
  /** Lifetime P&L NET of charges (realized + unrealized - lifetimeCharges). */
  overallPnl: number;
  availableMargin: number;
}

export interface HoldingDto {
  id: string;
  instrumentId: string;
  symbol: string;
  displayName: string;
  quantity: number;
  avgCost: number;
  ltp: number;
  currentValue: number;
  investedValue: number;
  overallPnl: number;
  overallPnlPct: number;
  /** This holding's move today, and its share of the account's Today's P&L.
   *  0 when the live feed cannot vouch for a session-open mark for this
   *  instrument — a real "we don't know", not a real zero. */
  dayChange: number;
  dayChangePct: number;
  priceStatus: 'live' | 'stale';
}

export interface TradeHistoryRow extends OrderAttribution {
  id: string;
  instrumentId: string;
  symbol: string;
  displayName: string;
  side: OrderSide;
  productType: ProductType;
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  netPnl: number;
  charges: number;
  executedAt: string;
}

export interface TradeHistoryFilters {
  from?: string;
  to?: string;
  symbol?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export type PortfolioValueRange = '1W' | '1M' | '3M' | '1Y' | 'ALL';
export type MonthlyReturnsRange = '3M' | '6M' | '1Y';

export interface PerformanceOverview {
  portfolioValue: number;
  prevClose: number;
  changeAmount: number;
  changePct: number;
  todaysPnl: number;
  overallPnl: number;
  overallReturnPct: number;
  investedAmount: number;
  availableBalance: number;
  unrealizedPnl: number;
  marginUsed: number;
  availableMargin: number;
  totalTrades: number;
  winCount: number;
  lossCount: number;
}

export interface TodayPerformance {
  todaysPnl: number;
  todaysReturnPct: number;
  todaysTrades: number;
  todaysRealizedPnl: number;
  todaysUnrealizedPnl: number;
  todaysCharges: number;
  topGainer: { symbol: string; pnl: number } | null;
  topLoser: { symbol: string; pnl: number } | null;
}

export interface PortfolioValuePoint {
  dateKey: string;
  value: number;
}
export interface DailyPnlBar {
  dateKey: string;
  realizedPnl: number;
  unrealizedPnl: number;
  /** That day's charges, already subtracted from `netPnl`. */
  charges: number;
  /** realized + unrealized - charges. */
  netPnl: number;
}
export interface MonthlyReturnBar {
  month: string;
  returnPct: number;
  pnl: number;
}
export interface DiaryEntry {
  dateKey: string;
  openingValue: number;
  closingValue: number;
  dailyReturnPct: number;
  realizedPnl: number;
  unrealizedPnl: number;
  fundsInOut: number;
  tradesCount: number;
  winCount: number;
  lossCount: number;
  charges: number;
  bestPerformer: { symbol: string; pnl: number } | null;
  worstPerformer: { symbol: string; pnl: number } | null;
  source: 'snapshot' | 'derived';
}

export interface ConvertPreview {
  currentMargin: number;
  projectedMargin: number;
  marginDelta: number;
}

export const PRODUCT_TYPE_LABELS: Record<ProductType, string> = {
  MIS: 'Intraday',
  CNC: 'Delivery',
  NRML: 'Delivery',
};

/** True when a session token exists at all — the order ticket disables
 *  placement (with a "sign in" message) rather than firing a request that
 *  can only 401. */
export function isSignedIn(): boolean {
  return getToken() != null;
}

/**
 * Canonical option-contract symbol the OMS trades by:
 * `UNDERLYING:YYYYMMDD:STRIKE:CE|PE` (e.g. `NIFTY:20260728:23800:CE`). MUST
 * stay byte-for-byte identical to the backend's `buildOptionSymbol`
 * (services/api/src/sim/market-price.service.ts) — the engine parses this exact
 * shape to resolve the contract. Colon-delimited so NSE symbols that contain
 * `-`/`&` (BAJAJ-AUTO, M&M) round-trip unambiguously.
 */
export function buildOptionSymbol(
  underlying: string,
  expiryIso: string,
  strike: number,
  optionType: 'CE' | 'PE',
): string {
  return `${underlying.toUpperCase()}:${expiryIso.replace(/-/g, '')}:${strike}:${optionType}`;
}

/**
 * The inverse of `buildOptionSymbol` — the contract back out of the canonical
 * symbol the OMS stores on an Order, Trade and Position.
 *
 * Mirrors `parseOptionSymbol` in services/api/src/sim/market-price.service.ts,
 * deliberately down to the rejections: anything that is not exactly four
 * colon-delimited parts with an 8-digit date, a positive numeric strike and a
 * CE/PE tail is NOT an option symbol and returns null rather than a
 * half-parsed guess. An equity symbol must fall through this cleanly, because
 * the only thing distinguishing `RELIANCE` from a contract is this shape.
 *
 * Needed on the client now that the blotter marks an option position against
 * the live chain itself (see lib/live/useLiveMarks): the position row knows
 * only this symbol, and the chain is addressed by underlying + expiry +
 * strike + type.
 */
export interface ParsedOptionSymbol {
  underlying: string;
  /** `YYYY-MM-DD`, as the bridge's /optionchain expects it. */
  expiryIso: string;
  strike: number;
  optionType: 'CE' | 'PE';
}

export function parseOptionSymbol(symbol: string): ParsedOptionSymbol | null {
  const parts = symbol.split(':');
  if (parts.length !== 4) return null;
  const [underlying, ymd, strikeStr, type] = parts;
  if (!/^\d{8}$/.test(ymd)) return null;
  if (type !== 'CE' && type !== 'PE') return null;
  const strike = Number(strikeStr);
  if (!Number.isFinite(strike) || strike <= 0) return null;
  if (!underlying) return null;
  return {
    underlying: underlying.toUpperCase(),
    expiryIso: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`,
    strike,
    optionType: type,
  };
}

export function placeOrder(req: PlaceOrderRequest): Promise<OrderDto> {
  return api('/sim/orders', { method: 'POST', body: JSON.stringify(req) });
}

export function fetchOrders(status?: OrderStatus[]): Promise<OrderDto[]> {
  const query = status && status.length > 0 ? `?status=${status.join(',')}` : '';
  return api(`/sim/orders${query}`);
}

export function cancelOrder(orderId: string): Promise<OrderDto> {
  return api(`/sim/orders/${orderId}`, { method: 'DELETE' });
}

export interface ModifyOrderRequest {
  quantity?: number;
  price?: number;
  triggerPrice?: number;
}

export function modifyOrder(orderId: string, patch: ModifyOrderRequest): Promise<OrderDto> {
  return api(`/sim/orders/${orderId}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export interface WalletResetResult {
  balance: number;
  cancelledOrders: number;
  closedPositions: number;
  clearedHoldings: number;
}

/** Puts the paper account back to ₹10,00,000 with nothing open. The server
 *  refuses without `confirm: true`, so a stray call cannot wipe a book. */
export function resetWallet(): Promise<WalletResetResult> {
  return api('/sim/wallet/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) });
}

export function fetchTrades(): Promise<TradeDto[]> {
  return api('/sim/trades');
}

export function fetchPositions(): Promise<PositionDto[]> {
  return api('/sim/positions');
}

export function fetchPortfolio(): Promise<PortfolioSummary> {
  return api('/sim/portfolio');
}

export function exitPosition(instrumentId: string, productType: ProductType = 'MIS'): Promise<OrderDto> {
  return api(`/sim/positions/${instrumentId}/exit?productType=${productType}`, { method: 'POST' });
}

export function exitAll(): Promise<unknown[]> {
  return api('/sim/positions/exit-all', { method: 'POST' });
}

export function previewConvertPosition(instrumentId: string, from: ProductType, to: ProductType): Promise<ConvertPreview> {
  return api(`/sim/positions/${instrumentId}/convert-preview?from=${from}&to=${to}`);
}

export function convertPosition(instrumentId: string, from: ProductType, to: ProductType): Promise<PositionDto> {
  return api(`/sim/positions/${instrumentId}/convert`, { method: 'POST', body: JSON.stringify({ from, to }) });
}

// ------------------------------------------------------------------ holdings

export function fetchHoldings(): Promise<HoldingDto[]> {
  return api('/sim/holdings');
}

export function sellHolding(instrumentId: string, quantity: number): Promise<HoldingDto | null> {
  return api(`/sim/holdings/${instrumentId}/sell`, { method: 'POST', body: JSON.stringify({ quantity }) });
}

// -------------------------------------------------------------- trade history

function tradeHistoryQuery(filters: TradeHistoryFilters): string {
  const params = new URLSearchParams();
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.symbol) params.set('symbol', filters.symbol);
  if (filters.search) params.set('search', filters.search);
  if (filters.page) params.set('page', String(filters.page));
  if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
  return params.toString();
}

export function fetchTradeHistory(filters: TradeHistoryFilters): Promise<{ rows: TradeHistoryRow[]; total: number }> {
  return api(`/sim/trade-history?${tradeHistoryQuery(filters)}`);
}

/** CSV export needs a raw (non-JSON) fetch — `api()` always parses JSON —
 *  then a client-side Blob download, since the browser has no other way to
 *  save an authenticated fetch response as a file. */
export async function downloadTradeHistoryCsv(filters: Omit<TradeHistoryFilters, 'page' | 'pageSize'>): Promise<void> {
  const token = getToken();
  const res = await fetch(`${API_URL}/sim/trade-history/export?${tradeHistoryQuery(filters)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error('Could not export trade history');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'trade-history.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// --------------------------------------------------------------- performance

export function fetchPerformanceOverview(): Promise<PerformanceOverview> {
  return api('/sim/performance/overview');
}

export function fetchTodayPerformance(): Promise<TodayPerformance> {
  return api('/sim/performance/today');
}

export function fetchPortfolioValueSeries(range: PortfolioValueRange): Promise<PortfolioValuePoint[]> {
  return api(`/sim/performance/portfolio-value?range=${range}`);
}

export function fetchDailyPnl(range: PortfolioValueRange): Promise<DailyPnlBar[]> {
  return api(`/sim/performance/daily-pnl?range=${range}`);
}

export function fetchMonthlyReturns(range: MonthlyReturnsRange): Promise<MonthlyReturnBar[]> {
  return api(`/sim/performance/monthly-returns?range=${range}`);
}

export function fetchDiary(page: number, pageSize = 30): Promise<{ rows: DiaryEntry[]; total: number }> {
  return api(`/sim/performance/diary?page=${page}&pageSize=${pageSize}`);
}
