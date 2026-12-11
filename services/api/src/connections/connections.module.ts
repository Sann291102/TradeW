import { Module } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { PrismaModule } from '../prisma/prisma.module';
import { ConnectionMonitorService } from './connection-monitor.service';

/** Connection monitoring. TelemetryModule is global, so the sink is injected without an import. */
@Module({
  imports: [PrismaModule, CommonModule],
  providers: [ConnectionMonitorService],
  exports: [ConnectionMonitorService],
})
export class ConnectionsModule {}
