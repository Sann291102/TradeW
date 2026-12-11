import { AdminEmailTemplatesController } from './email-templates.controller';
import { AdminBillingController } from './admin-billing.controller';
import { AdminNotificationsController } from './admin-notifications.controller';
import { AdminRegistryController } from './admin-registry.controller';
import { RegistryModule } from '../registry/registry.module';
import { AdminConnectionsController, AdminMarketDistributionController } from './admin-connections.controller';
import { ConnectionsModule } from '../connections/connections.module';
import { AdminTraderCeoController } from './admin-trader-ceo.controller';
import { TraderCeoModule } from '../trader-ceo/trader-ceo.module';
import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminGuard } from './admin.guard';
import { AdminAccessGuard } from './admin-access.guard';
import { AdminService } from './admin.service';
import { OperatorController } from './operator/operator.controller';
import { OperatorService } from './operator/operator.service';
import { AutonomousModule } from '../autonomous/autonomous.module';
import { BillingModule } from '../billing/billing.module';
import { SimModule } from '../sim/sim.module';
import { CognitionModule } from '../cognition/cognition.module';
import { PaperExecutionModule } from '../paper-execution/paper-execution.module';

/**
 * The admin portal's backend.
 *
 * Nothing is exported. No other module should depend on admin reads — if a
 * feature needs one of these queries, that is a sign the query belongs in the
 * feature's own module, not that it should reach across into the operator
 * surface. Keeping the boundary one-way also means the admin module can be
 * dropped from a deployment entirely (omit it from `AppModule`) and the
 * platform still builds.
 *
 * `PrismaModule` and `TelemetryModule` are both `@Global`, so neither is
 * imported here.
 *
 * `CognitionModule` is the one exception to the no-inbound-dependency rule
 * above, and it points the correct way: the console *reads* the network, the
 * network does not read the console. The import is here rather than the
 * cognition module being made global, so the dependency is visible in one file
 * instead of being ambient everywhere.
 *
 * Two guards are provided because there are two admin identities. `AdminGuard`
 * is the product-admin path (a signed-in TradeW user with `isAdmin`);
 * `AdminAccessGuard` is what `AdminController` actually uses, and it delegates
 * to `AdminGuard` unchanged when no operator assertion is present. `AdminGuard`
 * MUST stay in `providers` even though the controller no longer names it — Nest
 * has to be able to construct it to inject it into `AdminAccessGuard`.
 * `OperatorController`/`OperatorService` are the standalone-console path;
 * `OperatorService` is also injected into `AdminAccessGuard`, so it belongs to
 * this module rather than a separate one.
 */
@Module({
  // `PaperExecutionModule` is imported for the same reason and in the same
  // direction as `CognitionModule`: the console READS the execution loop and
  // configures it, the loop never reads the console. Nothing in
  // paper-execution imports anything from here.
  // `AutonomousModule` joins them for the same reason: the console reads the
  // brain's decisions, the brain never reads the console. It exports
  // `BrainJournalService` already and has no controller of its own.
  // `SimModule` for `FeedHealthService` alone: "is the market feed alive, and
  // if not, why" is the question that sits underneath most of this console,
  // and until now no API surface could tell a dead bridge from a dead broker
  // socket from a silent one.
  imports: [CognitionModule, PaperExecutionModule, AutonomousModule, SimModule, BillingModule, RegistryModule, ConnectionsModule, TraderCeoModule],
  controllers: [AdminController, OperatorController, AdminEmailTemplatesController, AdminBillingController, AdminNotificationsController, AdminRegistryController, AdminConnectionsController, AdminMarketDistributionController, AdminTraderCeoController],
  providers: [AdminService, AdminGuard, AdminAccessGuard, OperatorService],
})
export class AdminModule {}
