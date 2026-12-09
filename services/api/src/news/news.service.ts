import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { securityLog } from '../common/security-log';
import { validateFeedUrl } from './feed-url';

/**
 * Market news — real headlines from Indian financial newswires.
 *
 * Replaces `lib/mock/market.ts`'s NEWS array: six hand-written headlines
 * ("Nifty holds above 23,800 as IT and metals lead broad-based buying") with
 * frozen timestamps, which read as a live feed on a trading screen. It was at
 * least labelled "mock feed"; it is now simply real.
 *
 * Sourced from public RSS rather than a news API because every keyless news
 * API worth using now requires a key, and Twelve Data's /news endpoint is not
 * on this plan (404, verified 2026-07-28). RSS is the honest keyless option and
 * these are the wires Indian traders actually read.
 *
 * Dhan's own `/data/newsheadline` was added alongside them (2026-12-09) — read
 * through the live-feed bridge, which holds the broker credential and the
 * shared Data-API rate budget. It is ONE MORE SOURCE, never the only one: the
 * endpoint is on Dhan's Pro Traders Plan, so an account without it simply
 * contributes nothing and the newswires carry the page unchanged. Its items
 * carry no permalink, which is why `url` below is nullable.
 *
 * NOT classified, scored or ranked. Headlines are passed through with their
 * source and timestamp, newest first. Dhan ships an `overallSentiment` on every
 * item; the bridge drops it before it ever reaches this service, for the reason
 * in the next paragraph. `packages/ai-core` contains a 13-category
 * LLM news classifier and the schema has a NewsEvent model, but wiring either
 * would mean the platform asserting what a headline MEANS for an instrument —
 * a short step from a recommendation, and it needs its own compliance review
 * before it goes near a user. Reporting what was published is not that.
 */

interface FeedSource {
  /** Short label shown as the item's badge. */
  label: string;
  publisher: string;
  url: string;
}

const FEEDS: FeedSource[] = [
  {
    label: 'MARKETS',
    publisher: 'Economic Times',
    url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms',
  },
  {
    label: 'STOCKS',
    publisher: 'Economic Times',
    url: 'https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms',
  },
  {
    label: 'BUSINESS',
    publisher: 'Moneycontrol',
    url: 'https://www.moneycontrol.com/rss/business.xml',
  },
  {
    label: 'ECONOMY',
    publisher: 'Economic Times',
    url: 'https://economictimes.indiatimes.com/news/economy/rssfeeds/1373380680.cms',
  },
];

export interface NewsItemDto {
  id: string;
  title: string;
  summary: string;
  /**
   * The publisher's permalink, or null when the source publishes none.
   *
   * Nullable because of Dhan: its news API returns a headline and a body with
   * no link to anything. The alternative — synthesising a URL, or dropping
   * every Dhan item — would be inventing a destination or discarding real
   * news. Clients MUST render a null as plain text rather than an anchor; an
   * `<a href={undefined}>` is a link to the current page, which is a worse lie
   * than no link at all.
   */
  url: string | null;
  publishedAt: string;
  category: string;
  publisher: string;
}

/** Feeds update on the order of minutes; refetching per request would hammer
 *  the publishers for no benefit. */
const CACHE_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_ITEMS = 60;

/** The live-feed bridge, which owns the Dhan credential. Same env var every
 *  other services/api consumer of the bridge reads (see DhanBridgeSource). */
const BRIDGE_URL = (process.env.DHAN_LIVE_URL || 'http://localhost:4600').replace(/\/$/, '');

/**
 * Dhan's category enums mapped onto the badge vocabulary this feed already
 * speaks (MARKETS / STOCKS / BUSINESS / ECONOMY, plus the pills the /news page
 * offers but nothing filled until now: COMMODITIES, GLOBAL, POLICY).
 *
 * Mapped rather than passed through because the page filters with a substring
 * match on this string: raw `COMPANIES` matches none of the pills, so those
 * items would have been invisible under every filter except "All News".
 */
const DHAN_CATEGORY: Record<string, string> = {
  COMPANIES: 'STOCKS',
  EQUITY_MARKETS: 'MARKETS',
  DEBT_MARKETS: 'MARKETS',
  IPO: 'MARKETS',
  CURRENCY: 'MARKETS',
  CRYPTOCURRENCIES: 'MARKETS',
  INVESTMENT_IDEAS: 'MARKETS',
  MUTUAL_FUNDS: 'MARKETS',
  COMMODITIES: 'COMMODITIES',
  GLOBAL: 'GLOBAL',
  INTERNATIONAL_TRADE: 'GLOBAL',
  INDIAN_ECONOMY: 'ECONOMY',
  GLOBAL_ECONOMY: 'ECONOMY',
  GOVERNMENT_POLICY_AND_REGULATION: 'POLICY',
  INFRASTRUCTURE: 'BUSINESS',
  REAL_ESTATE: 'BUSINESS',
  STARTUPS: 'BUSINESS',
  TECHNOLOGY: 'BUSINESS',
};

/** One item as the bridge's `/news` route publishes it. Sentiment is already
 *  dropped there — see that route's header. */
interface BridgeNewsItem {
  id: string;
  title: string;
  summary: string;
  publishedAt: string;
  category: string;
  stockName: string | null;
  symbol: string | null;
}

@Injectable()
export class NewsService {
  private readonly logger = new Logger(NewsService.name);
  private cache: { at: number; items: NewsItemDto[] } | null = null;

  async headlines(limit = 40): Promise<NewsItemDto[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.items.slice(0, limit);
    }

    // One slow or dead publisher must not take the whole feed down with it.
    // Dhan rides in the same list: it is a source, not a special case, so an
    // account without the Pro Traders Plan costs exactly one rejected promise.
    const sources = [...FEEDS.map((f) => () => this.loadFeed(f)), () => this.loadDhanNews()];
    const settled = await Promise.allSettled(sources.map((run) => run()));
    const items = settled
      .filter((r): r is PromiseFulfilledResult<NewsItemDto[]> => r.status === 'fulfilled')
      .flatMap((r) => r.value);

    const failures = settled.filter((r) => r.status === 'rejected').length;
    if (items.length === 0) {
      throw new ServiceUnavailableException(
        `No market news available — all ${sources.length} news sources were unreachable.`,
      );
    }
    if (failures > 0) this.logger.warn(`${failures}/${sources.length} news sources failed; serving the rest`);

    // Newest first across all sources, de-duplicated on the URL where there is
    // one and the id where there is not.
    //
    // It used to be `url` alone, which worked only while every item had one.
    // Dhan publishes no permalink, so every Dhan headline would have shared
    // the same null "URL" and the whole set would have collapsed into a single
    // item. Switching to `id` alone is the other wrong answer: the same story
    // carried by two of these RSS feeds de-duplicates TODAY because both
    // publishers emit the same link, and their `guid` values are not
    // guaranteed to agree — so an id-only key would start showing the same
    // headline twice. Keying on the URL when present keeps that behaviour
    // exactly as it was and only changes it for items that have no URL to key
    // on, which is the only case that needed changing.
    const seen = new Set<string>();
    const merged = items
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
      .filter((i) => {
        const key = i.url ?? i.id;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_ITEMS);

    this.cache = { at: Date.now(), items: merged };
    return merged.slice(0, limit);
  }

  private async loadFeed(feed: FeedSource): Promise<NewsItemDto[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(feed.url, {
        signal: controller.signal,
        // Some publishers 403 a bare fetch with no UA.
        headers: { 'user-agent': 'TradeW/1.0 (+market news reader)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseRss(await res.text(), feed);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Dhan's own headlines, via the bridge's `/news` route.
   *
   * THROWS on a fault so the caller counts it as a failed source, exactly like
   * an unreachable newswire. The one case that is not a fault is an empty
   * list: Dhan answered and had nothing, which is an answer.
   *
   * A `fault` in the body is the bridge naming an upstream problem — most
   * likely `auth` on an account without the Pro Traders Plan. That is logged
   * once per cache miss (so at most every five minutes, not per request) and
   * is otherwise unremarkable: the page is still full of newswire headlines.
   */
  private async loadDhanNews(): Promise<NewsItemDto[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${BRIDGE_URL}/news?limit=50`, { signal: controller.signal });
      if (!res.ok) throw new Error(`bridge HTTP ${res.status}`);
      const body = (await res.json()) as { items?: BridgeNewsItem[]; fault?: string; error?: string };

      if (body.fault) {
        this.logger.warn(
          `Dhan news unavailable (${body.fault}): ${body.error ?? 'no detail'} — serving newswires only. ` +
            `/data/newsheadline needs an active Data API subscription on the Pro Traders Plan.`,
        );
        throw new Error(`dhan news ${body.fault}`);
      }
      if (!Array.isArray(body.items)) throw new Error('bridge returned no news array');

      return body.items.map((item) => ({
        id: item.id,
        // Dhan names the stock separately from the headline. Prefixing it is
        // the publisher's own convention on a company item and makes a bare
        // "Q2 profit rises 14%" legible in a mixed list.
        title: item.stockName && !item.title.includes(item.stockName) ? `${item.stockName}: ${item.title}` : item.title,
        summary: item.summary,
        // No permalink exists. See NewsItemDto.url — null, never a stand-in.
        url: null,
        publishedAt: item.publishedAt,
        category: DHAN_CATEGORY[item.category] ?? 'MARKETS',
        publisher: 'Dhan',
      }));
    } finally {
      clearTimeout(timer);
    }
  }
}

// ------------------------------------------------------------------ parsing

/**
 * Minimal RSS 2.0 reader.
 *
 * Hand-rolled rather than adding an XML dependency: these are four known feeds
 * in a fixed format, and the alternative is pulling a parser into the API for
 * one endpoint. It reads only well-formed <item> blocks and skips anything it
 * cannot make a title and link out of, so a malformed feed yields fewer items
 * rather than throwing.
 *
 * SECURITY: `<link>` is validated by `validateFeedUrl` before it can reach the
 * response. The value ends up in an `<a href>` in the browser, and React does
 * not block dangerous URL schemes in `href` — so a `javascript:` link in a feed
 * would be a click-to-execute XSS in the origin that holds the API bearer token.
 * Only http/https survive; an item whose link is rejected is DROPPED, because a
 * headline with no working link is not worth rendering. Title and summary
 * handling is unchanged (React escapes them as text content).
 */
function parseRss(xml: string, feed: FeedSource): NewsItemDto[] {
  const out: NewsItemDto[] = [];
  const blocks = xml.split('<item>').slice(1);
  const rejected: Record<string, number> = {};

  for (const raw of blocks) {
    const block = raw.split('</item>')[0];
    const title = tag(block, 'title');
    const link = tag(block, 'link');
    if (!title || !link) continue;

    const validated = validateFeedUrl(link);
    if (!validated.ok) {
      // Counted and logged in aggregate below rather than one line per item: a
      // broken feed would otherwise flood the log, and the useful signal is
      // "this publisher started emitting links we refuse", not each instance.
      rejected[validated.reason] = (rejected[validated.reason] ?? 0) + 1;
      continue;
    }

    const pubDate = tag(block, 'pubDate');
    const published = pubDate ? new Date(pubDate) : null;

    out.push({
      // The publisher's own guid when present; the VALIDATED link is the
      // fallback — never the raw one, or an unvalidated URL could re-enter
      // through the id field.
      id: tag(block, 'guid') || validated.url,
      title: decodeEntities(title),
      summary: decodeEntities(stripHtml(tag(block, 'description') ?? '')).slice(0, 400),
      url: validated.url,
      publishedAt: published && !Number.isNaN(published.getTime()) ? published.toISOString() : new Date().toISOString(),
      category: feed.label,
      publisher: feed.publisher,
    });
  }

  // A publisher that suddenly emits unusable links is worth knowing about, and a
  // `disallowed_scheme` count above zero is a security signal rather than a
  // parsing nuisance — it means feed content tried to reach the browser with a
  // scheme this application will not render.
  const rejectedCount = Object.values(rejected).reduce((a, b) => a + b, 0);
  if (rejectedCount > 0) {
    securityLog({
      event: 'news.feed.links_rejected',
      outcome: 'denied',
      detail: { publisher: feed.publisher, category: feed.label, rejectedCount, reasons: rejected },
    });
  }
  return out;
}

/** First occurrence of <tag>…</tag>, CDATA unwrapped and trimmed. */
function tag(block: string, name: string): string | null {
  const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(block);
  if (!match) return null;
  const value = match[1].replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '').trim();
  return value.length > 0 ? value : null;
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** The handful of entities these feeds actually emit. */
function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}
