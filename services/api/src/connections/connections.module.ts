import { Module } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { PrismaModule } from '../prisma/prisma.module';
import { ConnectionMonitorService } from './connection-monitor.service';
import { MarketDistributionService } from './market-distribution.service';

/** Connection monitoring and live market-data distribution. TelemetryModule is global, so the sink is injected without an import. */
@Module({
  imports: [PrismaModule, CommonModule],
  providers: [ConnectionMonitorService, MarketDistributionService],
  exports: [ConnectionMonitorService, MarketDistributionService],
})
export class ConnectionsModule {}
