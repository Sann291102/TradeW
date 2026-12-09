'use client';

import { useReducedMotion } from 'framer-motion';
import { cn, Badge } from '@tradew/ui';
import { INDEX_QUOTES, TICKER_EXTRA } from '@/lib/mock/market';
import { useDhanLiveFeed } from '@/lib/hooks/useDhanLiveFeed';
import { toDisplayRow, directionClass, directionOf, type QuoteDisplayRow } from '@/lib/markets/quoteDisplay';
import { changeOrDash, fmtPrice, pctOrDash } from '@/lib/format';

function TickerItem({ q }: { q: QuoteDisplayRow }) {
  return (
    <span className="mx-4 inline-flex items-baseline gap-2 whitespace-nowrap">
      <span className="text-xs font-semibold text-muted">{q.name}</span>
      <span className="font-mono text-xs font-bold tabular-nums text-text">{q.price}</span>
      <span className={cn('font-mono text-xs tabular-nums', directionClass(q.direction))}>{q.changePctText}</span>
    </span>
  );
}

/** The mock preview rows (TICKER_EXTRA, and INDEX_QUOTES when the bridge is
 *  unreachable) through the same projection, so preview and live data render
 *  by one set of rules rather than two. */
function previewRow(q: { symbol: string; name: string; ltp: number; change: number; changePct: number }): QuoteDisplayRow {
  return {
    symbol: q.symbol,
    name: q.name,
    ltp: q.ltp,
    change: q.change,
    changePct: q.changePct,
    price: fmtPrice(q.ltp),
    changeText: changeOrDash(q.change),
    changePctText: pctOrDash(q.changePct),
    direction: directionOf(q.change),
    atPreviousClose: false,
    priceSource: null,
  };
}

function MarketStatusBadge({ status }: { status: 'loading' | 'live' | 'closed' | 'unreachable' }) {
  if (status === 'live') return <Badge tone="positive" className="px-1.5 py-0 text-[9px]">MARKET LIVE</Badge>;
  if (status === 'closed') return <Badge tone="neutral" className="px-1.5 py-0 text-[9px]">MARKET CLOSED</Badge>;
  if (status === 'loading') return <Badge tone="neutral" className="px-1.5 py-0 text-[9px]">LOADING</Badge>;
  return <Badge tone="neutral" className="px-1.5 py-0 text-[9px]">PREVIEW</Badge>;
}

/**
 * Market ticker — the scrolling index strip, entirely real whenever the Dhan
 * live-feed bridge is reachable (real broker ticks, no DB, no auth — see
 * lib/dhanLiveFeed.ts). Colors are market-direction only. Honors
 * reduced-motion.
 *
 * ── WHY TICKER_EXTRA NO LONGER PRICES THE LIVE STRIP ───────────────────────
 *
 * It used to append four hand-written rows — Midcap Select, NIFTY IT, NIFTY
 * Auto, NIFTY Pharma — to the live ones unconditionally, on the stated
 * grounds that those indices were "not on Dhan's index set here". That was
 * true when it was written and stopped being true when the bridge started
 * publishing the NSE sectoral indices for the /news Top Sectors grid, and
 * MIDCPNIFTY as a sixth headline index.
 *
 * The result was a page that contradicted itself: the ticker read
 * "NIFTY IT 42,350.10 +0.76%" from a frozen constant while the sector tile a
 * few hundred pixels below read the real number from the same screen's feed.
 * Two different values for one index, both presented as current.
 *
 * So the live strip is now the bridge's own rows and nothing else: the
 * headline indices followed by the sector indices. Nifty Bank is published in
 * BOTH groups (it is a headline index and the banking sector), so it is
 * de-duplicated here or it would scroll past twice.
 *
 * TICKER_EXTRA is NOT deleted — `lib/instruments/catalog.ts` and
 * `lib/search/providers.ts` read it as a symbol → display-name map, so it
 * still backs search for these symbols. It prices only the PREVIEW strip now,
 * which is shown when the bridge cannot be reached at all and is badged
 * PREVIEW, where every row is openly placeholder data.
 *
 * A bridge too old to publish `sectors` simply yields the headline rows, and
 * one older still drops MIDCPNIFTY too: fewer rows, all of them true, and no
 * fabricated ones to contradict.
 */
export function Ticker() {
  const reduce = useReducedMotion();
  const { quotes, sectors, status } = useDhanLiveFeed();

  if (status === 'loading') {
    return (
      <div className="flex h-9 shrink-0 items-center gap-6 overflow-hidden border-b border-border bg-card px-4">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-3 w-28 motion-safe:animate-pulse rounded bg-border2/60" />
        ))}
      </div>
    );
  }

  const live = (status === 'live' || status === 'closed') && quotes;

  // Sector rows the headline group does not already carry. `sectors` is
  // optional — an older bridge omits it — and null is correctly treated as
  // "no sector rows to add" rather than an error.
  const extraSectors = live
    ? (sectors ?? []).filter((s) => !quotes.some((q) => q.symbol === s.symbol))
    : [];

  const items: QuoteDisplayRow[] = live
    ? [...quotes, ...extraSectors].map(toDisplayRow)
    : [...INDEX_QUOTES, ...TICKER_EXTRA].map(previewRow);

  if (reduce) {
    return (
      <div
        className="flex h-9 shrink-0 items-center gap-3 overflow-x-auto border-b border-border bg-card px-3"
        aria-label="Market index prices"
      >
        <div className="shrink-0"><MarketStatusBadge status={status} /></div>
        {items.map((q) => (
          <TickerItem key={q.symbol} q={q} />
        ))}
      </div>
    );
  }

  return (
    <div
      className="flex h-9 shrink-0 items-center gap-3 border-b border-border bg-card pl-3"
      aria-label="Market index prices"
    >
      <div className="shrink-0"><MarketStatusBadge status={status} /></div>
      {/* Badge lives outside the scrolling track on purpose: the marquee
          translates the whole track across 100%+ of its own width on a loop,
          so any fixed label placed *inside* it gets swept over repeatedly. */}
      <div className="group relative flex h-full flex-1 items-center overflow-hidden">
        <div className="tw-ticker flex min-w-full shrink-0 items-center group-hover:[animation-play-state:paused]">
          {items.map((q) => (
            <TickerItem key={`a-${q.symbol}`} q={q} />
          ))}
        </div>
        <div
          aria-hidden="true"
          className="tw-ticker flex min-w-full shrink-0 items-center group-hover:[animation-play-state:paused]"
        >
          {items.map((q) => (
            <TickerItem key={`b-${q.symbol}`} q={q} />
          ))}
        </div>
      </div>
    </div>
  );
}
