import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectionMonitorService } from './connection-monitor.service';
import { QUOTE_FRESH_MS, venueFreshness, type QuoteGroupRow } from './market-distribution';

/** The bridge's own report is this old before the view says it may be out of date. */
const BRIDGE_REPORT_STALE_MS = 90_000;

/**
 * Live market-data distribution in one read, from three independent sources
 * so no single one can paint the picture green:
 *
 *   1. the bridge's report of itself, from the API's last /health probe —
 *      Dhan feed state, tick freshness, and who it served;
 *   2. the measured links that read from the bridge (connection monitor);
 *   3. quote freshness per venue in the database, which the quotes API and
 *      holdings read (the OMS prices from the bridge, so this is one path of
 *      several, labelled as such).
 */
@Injectable()
export class MarketDistributionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionMonitorService,
  ) {}

  async snapshot(now = new Date()) {
    const [probe, links, rows] = await Promise.all([
      this.prisma.componentHeartbeat.findFirst({
        where: { componentId: 'process.live-feed', kind: 'probe' },
        orderBy: { lastBeatAt: 'desc' },
      }),
      this.connections.list(now),
      this.prisma.$queryRaw<Array<{ exchange: string; exchangeSegment: string | null; source: string; instruments: bigint; fresh: bigint; newest: Date | null }>>`
        SELECT i."exchange", i."exchangeSegment", q."source",
               COUNT(*) AS instruments,
               COUNT(*) FILTER (WHERE q."updatedAt" > ${new Date(now.getTime() - QUOTE_FRESH_MS)}) AS fresh,
               MAX(q."updatedAt") AS newest
        FROM "Quote" q JOIN "Instrument" i ON i."id" = q."instrumentId"
        GROUP BY i."exchange", i."exchangeSegment", q."source"`,
    ]);

    const quoteRows: QuoteGroupRow[] = rows.map((r) => ({
      exchange: r.exchange,
      exchangeSegment: r.exchangeSegment,
      source: r.source,
      instruments: Number(r.instruments),
      fresh: Number(r.fresh),
      newest: r.newest,
    }));

    const meta = (probe?.meta ?? null) as { reported?: Record<string, unknown>; latencyMs?: number } | null;
    const reportAgeMs = probe ? now.getTime() - probe.lastBeatAt.getTime() : null;

    return {
      generatedAt: now,
      bridge: probe
        ? {
            status: probe.status,
            detail: probe.detail,
            lastProbedAt: probe.lastBeatAt,
            reportAgeMs,
            reportStale: reportAgeMs !== null && reportAgeMs > BRIDGE_REPORT_STALE_MS,
            probeLatencyMs: meta?.latencyMs ?? null,
            reported: meta?.reported ?? null,
          }
        : null,
      bridgeNote: probe ? null : 'The API has not probed the bridge (no DHAN_LIVE_URL, or the service probe is off), so its own report is unknown.',
      consumers: links.filter((l) => l.toProcess === 'live-feed'),
      storedQuotes: {
        note:
          'Quotes stored in the database by the market-data ingestor, read by the quotes API and holdings. ' +
          'The paper OMS and the autonomous brain price from the bridge directly, so a venue with no stored ' +
          'quotes here can still trade: read the bridge report and the links above for that path.',
        venues: venueFreshness(quoteRows, now),
      },
    };
  }
}
