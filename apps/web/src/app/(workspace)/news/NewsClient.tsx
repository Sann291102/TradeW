'use client';

import { useState } from 'react';
import { Badge, Card, Skeleton, cn } from '@tradew/ui';
import { newsTime } from '@/lib/news';
import { useNews } from '@/lib/query/useNews';
import { HeadlineLink } from '@/components/news/HeadlineLink';
import { useDhanLiveFeed } from '@/lib/hooks/useDhanLiveFeed';
import { directionClass, directionOf, toDisplayRow } from '@/lib/markets/quoteDisplay';
import type { DhanLiveQuote } from '@/lib/dhanLiveFeed';
import { pctOrDash } from '@/lib/format';

/**
 * Market News — real headlines from Indian financial newswires.
 *
 * Previously six hardcoded strings in lib/mock/market.ts with frozen
 * timestamps, rendered on the dashboard as though it were a live feed.
 *
 * Headlines only: each item links out to the publisher. TradeW deliberately
 * does not summarise, score or interpret them — saying what a headline MEANS
 * for an instrument is a short step from a recommendation, and this product
 * observes rather than instructs. Reporting what was published is not that.
 */

const CATEGORY_TONE: Record<string, 'neutral' | 'brand' | 'warning'> = {
  MARKETS: 'brand',
  STOCKS: 'brand',
  BUSINESS: 'neutral',
  ECONOMY: 'warning',
  // Reachable only via Dhan's categories (see DHAN_CATEGORY in news.service).
  COMMODITIES: 'neutral',
  GLOBAL: 'neutral',
  POLICY: 'warning',
};

/**
 * The four cards in Market Snapshot, named by the bridge's index symbols.
 *
 * `displayName` is NOT used for the caption: the bridge calls them "Nifty 50",
 * "BSE Sensex", "Nifty Bank" and "India VIX", and this grid wants the short
 * upper-case forms the rest of the page uses.
 */
const SNAPSHOT_INDICES: { symbol: string; label: string }[] = [
  { symbol: 'NIFTY', label: 'NIFTY 50' },
  { symbol: 'SENSEX', label: 'SENSEX' },
  { symbol: 'BANKNIFTY', label: 'NIFTY BANK' },
  { symbol: 'INDIAVIX', label: 'INDIA VIX' },
];

/**
 * Short tile captions for the 3-across sector grid.
 *
 * The feed carries each index's REAL name ("Nifty IT", "NIFTY PSU Bank"),
 * because the scrolling ticker shows the same rows beside "Nifty 50" and a
 * bare "IT" would be meaningless there. This grid is the surface that wants
 * the short form, so this is where it is derived.
 *
 * Keyed by symbol rather than by trimming the name: symbols are stable Dhan
 * trading symbols, whereas the display names are vendor strings that have
 * already proven inconsistent in case ("Nifty IT" but "NIFTY Auto").
 */
const SECTOR_LABEL: Record<string, string> = {
  NIFTYIT: 'IT',
  'NIFTY FMCG': 'FMCG',
  'NIFTY PHARMA': 'PHARMA',
  'NIFTY AUTO': 'AUTO',
  'NIFTY METAL': 'METAL',
  'NIFTY REALTY': 'REALTY',
  'NIFTY MEDIA': 'MEDIA',
  'NIFTY PSU BANK': 'PSU BANK',
  BANKNIFTY: 'BANKING',
};

/** Fallback for a sector the map above does not name — drop a leading
 *  "NIFTY" and upper-case what is left, so an index added to the bridge
 *  without a caption here still renders something sane rather than a blank. */
function sectorCaption(symbol: string, displayName: string): string {
  const named = SECTOR_LABEL[symbol];
  if (named) return named;
  // `.toUpperCase()` always returns a string, so `??` would never fall
  // through here — an index literally named "Nifty" has to be caught by
  // checking the result, not by a nullish test that cannot fire.
  const trimmed = displayName.replace(/^nifty\s*/i, '').trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : symbol;
}

/**
 * "As on <date>, <time>" taken from the DATA, never from the clock.
 *
 * The card previously read "As on 05 Jun 2025, 3:30 PM" — a string literal,
 * six months stale, sitting above four hardcoded prices. Using `new Date()`
 * instead would have been a different lie: it would stamp the moment of RENDER
 * onto numbers that are a carried-forward previous close whenever the market
 * is shut. So the label reports when the feed last observed these quotes.
 */
function observedAt(quotes: DhanLiveQuote[]): string | null {
  const stamps = quotes
    .map((q) => (q.updatedAt ? Date.parse(q.updatedAt) : NaN))
    .filter((t) => Number.isFinite(t));
  if (stamps.length === 0) return null;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(Math.max(...stamps)));
}

/**
 * The shared "no data" note, so both widgets say the same thing rather than
 * one of them quietly keeping yesterday's numbers.
 *
 * `reason` is separate because the two cases are genuinely different and
 * saying the wrong one is its own small lie: a bridge that is running but too
 * old to publish sectors was very much REACHED, and telling the owner it could
 * not be would send them looking for a network fault instead of restarting it.
 */
function FeedUnavailable({ what, reason }: { what: string; reason: 'unreachable' | 'unsupported' }) {
  return (
    <p className="py-3 text-center text-xs leading-relaxed text-faint">
      {what} is unavailable —{' '}
      {reason === 'unreachable'
        ? 'the market-data feed could not be reached.'
        : 'the market-data feed is running an older build that does not publish sector indices. Restarting it will fix this.'}
    </p>
  );
}

export function NewsClient() {
  const [activeCat, setActiveCat] = useState<string>('All News');
  // Shares one cached request with the dashboard card and the terminal panel.
  const { items, error, refetch } = useNews();
  // The same shared bridge connection the ticker and dashboard already use —
  // no extra request for these two widgets.
  const { quotes, sectors, status } = useDhanLiveFeed();

  const feedDown = status === 'unreachable';
  const snapshotRows = quotes
    ? SNAPSHOT_INDICES.map(({ symbol, label }) => {
        const quote = quotes.find((q) => q.symbol === symbol);
        return { symbol, label, row: quote ? toDisplayRow(quote) : null };
      })
    : null;
  const observed = quotes ? observedAt(quotes) : null;

  // A snapshot arrived but carries no `sectors` key: the bridge is a build
  // older than this feature. That is "unavailable", NOT "still loading" —
  // without this the grid would spin forever against a bridge that is
  // otherwise perfectly healthy, until someone restarted it.
  const sectorsUnsupported = quotes !== null && sectors === null;

  // Best-performing sector first. Unknown moves sort last rather than being
  // treated as 0% — a sector with no price is not a flat sector.
  const sectorRows = sectors
    ? [...sectors]
        .sort((a, b) => {
          const av = typeof a.changePct === 'number' ? a.changePct : Number.NEGATIVE_INFINITY;
          const bv = typeof b.changePct === 'number' ? b.changePct : Number.NEGATIVE_INFINITY;
          return bv - av;
        })
        .map((q) => ({
          symbol: q.symbol,
          label: sectorCaption(q.symbol, q.displayName),
          changePct: q.changePct,
        }))
    : null;

  const categories = ['All News', 'Market', 'Economy', 'Stocks', 'Commodities', 'Global', 'Policy', 'Results'];

  const filteredItems = items?.filter((item) => {
    if (activeCat === 'All News') return true;
    return item.category.toLowerCase().includes(activeCat.toLowerCase());
  });

  return (
    <div className="mx-auto max-w-[1400px] space-y-4 p-4">
      {/* Header title */}
      <div>
        <h1 className="text-xl font-extrabold text-text">Market News</h1>
        <p className="text-xs text-faint">Real-time market news and insights</p>
      </div>

      {/* Filter pills bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-card p-2 border border-border/80">
        <div className="flex flex-wrap items-center gap-1.5 overflow-x-auto">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setActiveCat(cat)}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-bold transition-colors duration-micro',
                activeCat === cat ? 'bg-teal-bg text-teal' : 'text-muted hover:bg-hover hover:text-text',
              )}
            >
              {cat}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 pr-1">
          <button className="flex items-center gap-1 rounded-md border border-border2 bg-bg px-2.5 py-1 text-xs text-muted hover:text-text">
            <span>⚙</span> Filter
          </button>
          <select className="rounded-md border border-border2 bg-bg px-2 py-1 text-xs text-muted">
            <option>Latest</option>
            <option>Most Popular</option>
          </select>
        </div>
      </div>

      {/* Main 2-column layout */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_360px]">
        {/* Left column: News Feed */}
        <div className="space-y-3">
          {error && (
            <div role="alert" className="rounded-lg bg-amber-bg px-3 py-2 text-xs leading-relaxed text-amber">
              <p>{error}</p>
              <button
                type="button"
                onClick={refetch}
                className="mt-1.5 font-semibold underline underline-offset-2 hover:no-underline"
              >
                Try again
              </button>
            </div>
          )}

          {!items && !error && (
            <div className="space-y-3">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-28 w-full" />
              ))}
            </div>
          )}

          {filteredItems && (
            <div className="space-y-3">
              {filteredItems.map((n, idx) => (
                <Card key={n.id} className="p-3 transition-colors hover:border-teal/50">
                  <div className="flex flex-col gap-3 sm:flex-row">
                    <div className="h-24 w-full shrink-0 overflow-hidden rounded-lg bg-border/40 sm:w-36">
                      <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-navy/30 to-teal/10 text-xl font-bold text-teal/40">
                        {n.category.slice(0, 3)}
                      </div>
                    </div>
                    <div className="flex flex-1 flex-col justify-between">
                      <div>
                        <div className="flex items-center gap-2">
                          <Badge tone={CATEGORY_TONE[n.category] ?? 'brand'} className="px-1.5 py-0 text-[9px] font-bold uppercase">
                            {n.category}
                          </Badge>
                          <span className="text-[10.5px] text-faint">{newsTime(n.publishedAt)}</span>
                        </div>
                        <HeadlineLink
                          url={n.url}
                          className="mt-1 block text-sm font-bold leading-snug text-text transition-colors"
                          linkClassName="hover:text-teal"
                        >
                          {n.title}
                        </HeadlineLink>
                        {n.summary && <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted">{n.summary}</p>}
                      </div>
                      <div className="mt-2 flex items-center justify-between text-[11px] text-faint">
                        <span>{n.publisher}</span>
                        <div className="flex items-center gap-3">
                          <button className="hover:text-text" title="Bookmark">🔖</button>
                          <button className="hover:text-text" title="Share">↗</button>
                        </div>
                      </div>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>

        {/* Right column: Right Rail Widgets */}
        <div className="space-y-4">
          {/* Market Snapshot — live, from the Dhan bridge */}
          <Card
            title="Market Snapshot"
            subtitle={observed ? `As on ${observed}` : undefined}
          >
            {feedDown || (quotes && snapshotRows && snapshotRows.every((r) => !r.row)) ? (
              <FeedUnavailable what="The market snapshot" reason="unreachable" />
            ) : !snapshotRows ? (
              <div className="grid grid-cols-2 gap-2">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-[58px] w-full" />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2 text-xs">
                {snapshotRows.map(({ symbol, label, row }) => (
                  <div key={symbol} className="rounded-lg border border-border/80 bg-bg p-2">
                    <div className="text-[10px] text-faint">{label}</div>
                    <div className="font-mono font-bold text-text">{row ? row.price : '—'}</div>
                    <div
                      className={cn(
                        'text-[10px] font-bold',
                        directionClass(row ? row.direction : 'neutral'),
                      )}
                    >
                      {row ? row.changePctText : '—'}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <a href="/markets" className="mt-3 block text-center text-xs font-bold text-teal hover:underline">
              View More Market Data →
            </a>
          </Card>

          {/* Top Sectors — live NSE sectoral indices, best first */}
          <Card title="Top Sectors" subtitle="NSE sectoral indices">
            {feedDown || sectorsUnsupported || (sectorRows && sectorRows.length === 0) ? (
              <FeedUnavailable
                what="Sector performance"
                reason={sectorsUnsupported && !feedDown ? 'unsupported' : 'unreachable'}
              />
            ) : !sectorRows ? (
              <div className="grid grid-cols-3 gap-1.5">
                {Array.from({ length: 9 }).map((_, i) => (
                  <Skeleton key={i} className="h-[46px] w-full" />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-1.5 text-center text-xs">
                {sectorRows.map((sector) => {
                  const direction = directionOf(sector.changePct);
                  return (
                    <div
                      key={sector.symbol}
                      className={cn(
                        'rounded-md p-2',
                        direction === 'up' ? 'bg-up-bg' : direction === 'down' ? 'bg-down-bg' : 'bg-bg',
                      )}
                    >
                      <div className="truncate text-[10px] font-bold text-text" title={sector.label}>
                        {sector.label}
                      </div>
                      <div className={cn('text-[10.5px] font-bold', directionClass(direction))}>
                        {pctOrDash(sector.changePct)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          {/* Trending Topics */}
          <Card title="Trending Topics">
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between rounded-lg bg-bg p-2">
                <span className="font-semibold text-text">1. Iran Peace Talks</span>
                <Badge tone="negative" className="px-1.5 py-0 text-[9px]">High Impact</Badge>
              </div>
              <div className="flex items-center justify-between rounded-lg bg-bg p-2">
                <span className="font-semibold text-text">2. RBI Interest Rate Policy</span>
                <Badge tone="negative" className="px-1.5 py-0 text-[9px]">High Impact</Badge>
              </div>
              <div className="flex items-center justify-between rounded-lg bg-bg p-2">
                <span className="font-semibold text-text">3. AI Leadership Changes</span>
                <Badge tone="warning" className="px-1.5 py-0 text-[9px]">Medium Impact</Badge>
              </div>
              <div className="flex items-center justify-between rounded-lg bg-bg p-2">
                <span className="font-semibold text-text">4. FDI in E-commerce</span>
                <Badge tone="warning" className="px-1.5 py-0 text-[9px]">Medium Impact</Badge>
              </div>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
