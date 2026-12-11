import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AdminAccessGuard } from './admin-access.guard';
import { ConnectionMonitorService } from '../connections/connection-monitor.service';
import { MarketDistributionService } from '../connections/market-distribution.service';
import { SECURITY } from '../swagger/swagger.setup';

/**
 * Agent-to-agent and service-to-service connections, each with its status
 * derived from observed traffic: source, destination, last successful
 * transmission, message counts, latency, freshness, errors.
 */
@ApiTags('Admin')
@ApiSecurity({ [SECURITY.bearer]: [], [SECURITY.adminToken]: [] })
@Controller('admin/connections')
@UseGuards(AdminAccessGuard)
export class AdminConnectionsController {
  constructor(private readonly connections: ConnectionMonitorService) {}

  @Get()
  async list() {
    const items = await this.connections.list();
    const counts: Record<string, number> = {};
    for (const c of items) counts[c.status] = (counts[c.status] ?? 0) + 1;
    return { generatedAt: new Date(), counts, items };
  }

  /** `id` is URL-encoded by the client (it contains `->` and `:`). */
  @Get(':id')
  detail(@Param('id') id: string) {
    return this.connections.detail(decodeURIComponent(id));
  }
}

/**
 * Live market-data distribution: the bridge's own report (Dhan feed, ticks,
 * who it served), the measured links that read from it, and quote freshness
 * per venue against that venue's session.
 */
@ApiTags('Admin')
@ApiSecurity({ [SECURITY.bearer]: [], [SECURITY.adminToken]: [] })
@Controller('admin/market-data')
@UseGuards(AdminAccessGuard)
export class AdminMarketDistributionController {
  constructor(private readonly distribution: MarketDistributionService) {}

  @Get('distribution')
  snapshot() {
    return this.distribution.snapshot();
  }
}
