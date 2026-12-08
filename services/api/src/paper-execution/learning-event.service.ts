import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  LEARNING_CYCLE_FAILED,
  LEARNING_CYCLE_STARTED,
  LEARNING_CYCLE_SUCCEEDED,
  buildCycleFailedMetadata,
  buildCycleSucceededMetadata,
  type CycleSucceededFacts,
} from './learning-events';

/**
 * Writes the learning cycle's audit trail.
 *
 * ## An audit write must never be the reason a cycle fails
 *
 * This is the single rule the whole class is shaped around, and it is the same
 * one `RuntimeMarkerService` records for the boot markers. The consequence of
 * getting it wrong is specific and bad: `learnTick` stamps `lastLearnedDate`
 * only on success, precisely so a failed run is retried on the next poll. If a
 * throwing audit write escaped, it would prevent that stamp, and the cycle
 * would re-run every five minutes for the rest of the day — a diagnostic that
 * manufactures the fault it exists to report.
 *
 * So every write is wrapped. A failure here degrades observability and nothing
 * else, and says so at `warn`.
 *
 * ## Why a service and not three inline `prisma.auditEvent.create` calls
 *
 * The event names and metadata shapes are the contract a reader depends on.
 * Keeping them in one place with `learning-events.ts` means a spec can assert
 * them without standing up a scheduler, a timer or a database.
 */
@Injectable()
export class LearningEventService {
  private readonly logger = new Logger(LearningEventService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * A cycle began.
   *
   * Called only AFTER every guard in `learnTick` has passed — not on the
   * skipped ticks. The learn timer fires every five minutes and the cycle runs
   * once a day, so emitting on entry would write ~288 rows a day saying
   * "nothing happened", which is its own kind of blindness and would bury the
   * one row that matters.
   */
  async cycleStarted(sessionDate: string): Promise<void> {
    await this.write(LEARNING_CYCLE_STARTED, { sessionDate });
  }

  /** A cycle finished and wrote its review. Counts only — see the metadata builder. */
  async cycleSucceeded(facts: CycleSucceededFacts): Promise<void> {
    await this.write(LEARNING_CYCLE_SUCCEEDED, buildCycleSucceededMetadata(facts));
  }

  /** A cycle threw. Emitted from the existing `catch`, so it changes no control flow. */
  async cycleFailed(args: { sessionDate: string; error: unknown; durationMs: number }): Promise<void> {
    await this.write(LEARNING_CYCLE_FAILED, buildCycleFailedMetadata(args));
  }

  /**
   * One row, and it can never throw.
   *
   * `userId`, `ip` and `userAgent` stay null: this is a fact about a scheduled
   * job, not about a person.
   */
  private async write(eventType: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { eventType, metadata: metadata as never } });
    } catch (err) {
      this.logger.warn(
        `could not write the ${eventType} audit event — ${err instanceof Error ? err.message : String(err)}. ` +
          'The learning cycle itself is unaffected.',
      );
    }
  }
}
