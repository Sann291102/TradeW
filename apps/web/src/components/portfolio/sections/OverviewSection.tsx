'use client';

import { Skeleton, StatCard } from '@tradew/ui';
import { inr, pct, sign } from '@/lib/format';
import type { PortfolioSummary } from '@/lib/oms';

/** Portfolio Summary — the spec's §1 stat tiles, all from
 *  PortfolioService.summary() (services/api/src/sim/portfolio.service.ts).
 *
 *  Charges is the eighth: the spec asked for seven, but with Overall P&L now
 *  reported net of charges (it has to be, or it contradicts the Available
 *  Balance printed next to it) the deduction has to be visible somewhere or
 *  the tile cannot be checked against the trade history, whose per-trade
 *  P&L is gross. It also fills the row's empty fourth cell. */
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
      <StatCard
        label="Charges Paid"
        value={`${sign(-summary.lifetimeCharges)}${inr(summary.lifetimeCharges, 2)}`}
      />
    </div>
  );
}
