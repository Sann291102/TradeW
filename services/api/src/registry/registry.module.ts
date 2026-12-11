import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CommonModule } from '../common/common.module';
import { RegistryService } from './registry.service';
import { ServiceProbeService } from './service-probe.service';

/**
 * The agent registry and the infrastructure probe. TelemetryModule is global,
 * so the sink is injected without an import.
 */
@Module({
  imports: [PrismaModule, CommonModule],
  providers: [RegistryService, ServiceProbeService],
  exports: [RegistryService, ServiceProbeService],
})
export class RegistryModule {}
