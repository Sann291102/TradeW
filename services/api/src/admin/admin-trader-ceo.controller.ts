import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AdminAccessGuard } from './admin-access.guard';
import { TraderCeoQueryService } from '../trader-ceo/trader-ceo-query.service';
import { SECURITY } from '../swagger/swagger.setup';

/**
 * The Trader CEO dashboard's reads: its mode and what that mode does, its
 * recent verdicts, and one decision's full trace — every contributor, the
 * conflicts, and what happened afterwards (joined, never written in).
 */
@ApiTags('Admin')
@ApiSecurity({ [SECURITY.bearer]: [], [SECURITY.adminToken]: [] })
@Controller('admin/trader-ceo')
@UseGuards(AdminAccessGuard)
export class AdminTraderCeoController {
  constructor(private readonly ceo: TraderCeoQueryService) {}

  @Get('status')
  status() {
    return this.ceo.status();
  }

  @Get('decisions')
  list(
    @Query('symbol') symbol?: string,
    @Query('verdict') verdict?: string,
    @Query('path') path?: string,
    @Query('since') since?: string,
    @Query('limit') limit?: string,
  ) {
    return this.ceo.list({ symbol, verdict, path, since, limit: limit ? Number(limit) : undefined });
  }

  @Get('decisions/:id')
  trace(@Param('id') id: string) {
    return this.ceo.trace(id);
  }
}
