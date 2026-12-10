'use client';

import { Skeleton, StatCard } from '@tradew/ui';
import { inr, pct, sign } from '@/lib/format';
import type { PortfolioSummary } from '@/lib/oms';

/** Portfolio Summary — the spec's §1 stat tiles, all from
 *  PortfolioService.summary() (services/api/src/sim/portfolio.service.ts).
 *
 *  Charges is the eighth: the spec asked for seven, but with BOTH P&L tiles
 *  now reported net of charges (they have to be, or they contradict the
 *  Available Balance printed next to them) the deduction has to be visible
 *  somewhere or neither tile can be checked against the trade history, whose
 *  per-trade P&L is gross. It carries the lifetime figure as its value and
 *  the day's as its delta, which is what Today's P&L has netted. It also
 *  fills the row's empty fourth cell. */
export function OverviewSection({ summary }: { summary: PortfolioSummary | null }) {
  if (!summary) {
    return (
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-20 w-full" />
        ))}
      </div>
    );
  }

  const pctOfStart = (v: number) => (summary.startingBalance ? pct((v / summary.startingBalance) * 100) : undefined);

  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <StatCard label="Available Balance" value={inr(summary.availableBalance, 2)} />
      <StatCard label="Invested Amount" value={inr(summary.investedAmount, 2)} />
      <StatCard label="Current Value" value={inr(summary.currentValue, 2)} />
      {/* Net of today's charges, like Overall P&L below — see
          PortfolioSummary.dailyPnl. What was netted is the small figure under
          Charges Paid. */}
      <StatCard
        label="Today's P&L"
        value={`${sign(summary.dailyPnl)}${inr(Math.abs(summary.dailyPnl), 2)}`}
        delta={pctOfStart(summary.dailyPnl)}
      />
      <StatCard
        label="Overall P&L"
        value={`${sign(summary.overallPnl)}${inr(Math.abs(summary.overallPnl), 2)}`}
        delta={pctOfStart(summary.overallPnl)}
      />
      <StatCard label="Margin Used" value={inr(summary.marginUsed, 2)} />
      <StatCard label="Available Margin" value={inr(summary.availableMargin, 2)} />
      {/* Already subtracted from Overall P&L above — shown so the two can be
          reconciled against the gross P&L the trade history prints. */}
      {/* `sign` of the negated amount, not a hard-coded "-": `inr` takes the
          absolute value, so a hyphen would print "-₹0.00" on an account that
          has never traded. */}
      {/* The day's figure rides along as the delta rather than taking a ninth
          tile, and `deltaTone` is pinned neutral: it is a cost, not a market
          move, so it must not be painted green or red by the sign inference. */}
      <StatCard
        label="Charges Paid"
        value={`${sign(-summary.lifetimeCharges)}${inr(summary.lifetimeCharges, 2)}`}
        delta={`${inr(summary.todaysCharges, 2)} today`}
        deltaTone="neutral"
      />
    </div>
  );
}
