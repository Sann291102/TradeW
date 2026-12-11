import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpException,
  Logger,
  Optional,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { recordEdge } from '@tradew/ai-core';
import { Prisma } from '@prisma/client';
import { timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { istDateKey } from '../discipline/market-calendar';

/**
 * Inbound ingress for the Python Sentinel service (services/sentinel-py).
 *
 * This is the ONE direction services/api does not already have: the existing
 * `SentinelApiService` calls *out* to Sentinel on the request path, but the
 * watch engine runs on its own sweep loop with no request to answer, so it
 * has to be able to push.
 *
 * Excluded from the public reference: this is a service-to-service route, not
 * a product API, and it authenticates with a shared token rather than a user
 * JWT. It writes a row for the userId in the payload, so the token is the
 * only thing standing between a caller and writing to any user's drawer —
 * hence the constant-time compare and the fail-closed check on a weak value.
 */

interface NotifyBody {
  userId?: unknown;
  category?: unknown;
  title?: unknown;
  body?: unknown;
  metadata?: unknown;
}

/**
 * Minimum length before the token is considered configured at all. Matches
 * the fail-closed posture of sentinel's own ServiceTokenGuard: an unset or
 * placeholder secret must deny everything rather than accept everything.
 */
const MIN_TOKEN_LENGTH = 24;

@ApiExcludeController()
@Controller('internal/sentinel-py')
export class SentinelPyController {
  private readonly logger = new Logger(SentinelPyController.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notifications?: NotificationService,
  ) {}

  @Post('notify')
  async notify(@Headers('x-service-token') token: string | undefined, @Body() body: NotifyBody) {
    // The sentinel-py → API link, measured where it lands. A rejected token or
    // a server-side failure is a failing link; a 400 for a malformed body is a
    // working link carrying a bad message.
    const startedAt = Date.now();
    try {
      const result = await this.handleNotify(token, body);
      recordEdge('sentinel-py->api:notify', { ok: true, observedFrom: 'in', latencyMs: Date.now() - startedAt });
      return result;
    } catch (err) {
      const status = err instanceof HttpException ? err.getStatus() : 500;
      // An unauthenticated caller is not sentinel-py and must not be able to
      // turn its link red, so a 401/403 is not recorded as link traffic.
      if (status !== 401 && status !== 403) {
        recordEdge('sentinel-py->api:notify', {
          ok: status < 500,
          observedFrom: 'in',
          latencyMs: Date.now() - startedAt,
          error: status >= 500 ? (err as Error).message : undefined,
        });
      }
      throw err;
    }
  }

  private async handleNotify(token: string | undefined, body: NotifyBody) {
    this.assertAuthorized(token);

    const userId = typeof body.userId === 'string' ? body.userId : '';
    const title = typeof body.title === 'string' ? body.title : '';
    const text = typeof body.body === 'string' ? body.body : '';
    if (!userId || !title || !text) {
      throw new BadRequestException('userId, title and body are required');
    }

    const metadata =
      body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
        ? (body.metadata as Record<string, unknown>)
        : {};
    const dedupeKey = typeof metadata.dedupeKey === 'string' ? metadata.dedupeKey : '';
    const tradingDate = typeof metadata.tradingDate === 'string' ? metadata.tradingDate : istDateKey();

    // Durable dedupe on the same terms as SentinelEventDispatcher: one row per
    // key per IST trading day, so a sweep that re-evaluates the same state
    // after a restart does not re-notify someone about something they read.
    if (dedupeKey && (await this.alreadySent(userId, dedupeKey, tradingDate))) {
      return { written: 0, deduped: true };
    }

    const rowDedupeKey = dedupeKey ? `sentinel-py:${dedupeKey}:${tradingDate}` : undefined;
    let created;
    try {
      created = await this.prisma.notification.create({
        data: {
          userId,
          // The Python service is observation-only, same as the TS one; its
          // alerts belong in the existing 'sentinel' category rather than a new
          // enum member that would need a migration.
          category: 'sentinel' as const,
          title,
          body: text,
          ...(rowDedupeKey ? { dedupeKey: rowDedupeKey } : {}),
          // Named explicitly rather than spread, matching
          // SentinelEventDispatcher.toNotification: the set of things that can
          // reach the database is exactly the set written here, whatever else
          // sentinel-py starts sending.
          metadata: {
            source: 'sentinel-py',
            dedupeKey,
            tradingDate,
            watchSessionId: metadata.watchSessionId ?? null,
            strategyId: metadata.strategyId ?? null,
            symbol: metadata.symbol ?? null,
            strike: metadata.strike ?? null,
            optionType: metadata.optionType ?? null,
            state: metadata.state ?? null,
            previousState: metadata.previousState ?? null,
            tier: metadata.tier ?? null,
            reason: metadata.reason ?? null,
            // In-trade fields (P4). Without these three the drawer cannot tell a
            // milestone from an invalidation — every in-trade alert arrives with
            // tier 'in_trade' and nothing else to distinguish it. All three
            // describe something that already happened; sentinel-py's compliance
            // guard is what keeps entry/stop/target levels out of this payload.
            event: metadata.event ?? null,
            rMultiple: metadata.rMultiple ?? null,
            milestone: metadata.milestone ?? null,
          },
        },
      });
    } catch (err) {
      if (rowDedupeKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { written: 0, deduped: true };
      }
      throw err;
    }

    if (created && this.notifications) {
      this.notifications.pushToStream(userId, this.notifications.toItem(created));
    }

    return { written: 1, deduped: false };
  }

  private assertAuthorized(token: string | undefined): void {
    const expected = process.env.SENTINEL_PY_SERVICE_TOKEN ?? '';
    if (expected.length < MIN_TOKEN_LENGTH) {
      this.logger.warn('SENTINEL_PY_SERVICE_TOKEN is unset or too short — denying sentinel-py ingress');
      throw new UnauthorizedException('Invalid service token');
    }
    const supplied = token ?? '';
    const a = Buffer.from(supplied);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Invalid service token');
    }
  }

  private async alreadySent(userId: string, dedupeKey: string, tradingDate: string): Promise<boolean> {
    const dayStart = new Date(`${tradingDate}T00:00:00+05:30`);
    const rows = await this.prisma.notification.findMany({
      where: { userId, category: 'sentinel', createdAt: { gte: dayStart } },
      select: { metadata: true },
    });
    return rows.some((row) => {
      const meta = row.metadata as { dedupeKey?: unknown } | null;
      return !!meta && meta.dedupeKey === dedupeKey;
    });
  }
}
