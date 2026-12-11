import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ExecutionControlService } from '../paper-execution/execution-control.service';
import { LayerAClient } from './layer-a.client';
import { TraderCeoService } from './trader-ceo.service';
import { TraderCeoQueryService } from './trader-ceo-query.service';

/**
 * The Trader CEO. Imported by the autonomous brain (Path B verdicts), Sentinel
 * paper execution (Path A shadow records) and the admin console (reads).
 *
 * `ExecutionControlService` is provided here as the autonomous module already
 * provides its own: it is a stateless reader of one table row.
 */
@Module({
  imports: [PrismaModule],
  providers: [TraderCeoService, TraderCeoQueryService, LayerAClient, ExecutionControlService],
  exports: [TraderCeoService, TraderCeoQueryService],
})
export class TraderCeoModule {}
