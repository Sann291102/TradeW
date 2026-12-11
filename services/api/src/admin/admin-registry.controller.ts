import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AdminAccessGuard } from './admin-access.guard';
import { RegistryService } from '../registry/registry.service';
import { SECURITY } from '../swagger/swagger.setup';

/**
 * The agent registry for the command center: every registered component with
 * its identity, responsibilities and a status derived only from measurements.
 */
@ApiTags('Admin')
@ApiSecurity({ [SECURITY.bearer]: [], [SECURITY.adminToken]: [] })
@Controller('admin/registry')
@UseGuards(AdminAccessGuard)
export class AdminRegistryController {
  constructor(private readonly registry: RegistryService) {}

  /** All components and processes, with runtime status and the evidence behind it. */
  @Get()
  snapshot() {
    return this.registry.snapshot();
  }

  /** One component: status, evidence, recent runs, transitions and errors. */
  @Get('components/:id')
  component(@Param('id') id: string) {
    return this.registry.component(id);
  }
}
