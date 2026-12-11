/**
 * The autonomous decision engine.
 *
 * Deliberately a SEPARATE module from `PaperExecutionModule` rather than a
 * folder inside it. The existing module is the Sentinel-driven option path,
 * which is working and must keep working (it placed the only two real bot
 * trades this repository has). Growing it a second decision source would put
 * both paths in one dependency graph, and the first accidental import between
 * them would make "the engine runs with Sentinel disabled" untrue.
 *
 * This module IS registered in the application, because the parallel brain has
 * to actually run to collect anything. What it is not is authoritative: it
 * provides no controller, exports nothing into the order path, and holds no
 * reference to `OrderService`, a wallet or an execution adapter. Its timers do
 * not start unless `AUTONOMOUS_OBSERVER_ENABLED=true`, and even then the only
 * thing they can do is read market data and write to three tables that nothing
 * on the order path reads.
 *
 * Those tables are no longer write-only: the admin console reads
 * `AutonomousCandidate`'s execution columns to answer "why is the brain not
 * trading?". That direction is one-way — the console reads the brain, the
 * brain never reads the console — so it does not widen what the brain can do.
 *
 * Placing an order additionally requires `AUTONOMOUS_ENGINE_ENABLED` — a switch
 * that currently has no reader at all, because no such code path exists.
 */

import { Module } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { PrismaModule } from '../prisma/prisma.module';
import { SimModule } from '../sim/sim.module';
import { AutonomousExecutionService } from './autonomous-execution.service';
import { AutonomousPositionManagerService } from './autonomous-position-manager.service';
import { ContractSelectorService } from './contract-selector.service';
import { BinanceSource } from './binance.source';
import { BrainJournalService } from './brain-journal.service';
import { BrainObserverService } from './brain-observer.service';
import { DhanBridgeSource } from './dhan-bridge.source';
import { OutcomeResolverService } from './outcome-resolver.service';
import { SentinelBenchmarkService } from './sentinel-benchmark.service';
import { SetupScannerService } from './setup-scanner.service';
import { ExecutionAccountService } from '../paper-execution/execution-account.service';
import { ExecutionControlService } from '../paper-execution/execution-control.service';
import { TraderCeoModule } from '../trader-ceo/trader-ceo.module';

@Module({
  imports: [PrismaModule, CommonModule, SimModule, TraderCeoModule],
  providers: [
    DhanBridgeSource,
    BinanceSource,
    SetupScannerService,
    BrainJournalService,
    OutcomeResolverService,
    SentinelBenchmarkService,
    ContractSelectorService,
    AutonomousExecutionService,
    AutonomousPositionManagerService,
    BrainObserverService,
    // The operator's halt and the account authorization Path A obeys. Provided
    // here rather than imported from PaperExecutionModule, which would pull the
    // whole Sentinel loop in; both hold no state of their own (every read goes
    // to the database), so a second instance cannot disagree with the first.
    ExecutionControlService,
    ExecutionAccountService,
  ],
  exports: [
    SetupScannerService,
    BrainJournalService,
    OutcomeResolverService,
    BrainObserverService,
    ContractSelectorService,
    AutonomousExecutionService,
    AutonomousPositionManagerService,
  ],
})
export class AutonomousModule {}
