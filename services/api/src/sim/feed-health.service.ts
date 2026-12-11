import { emitHeartbeat } from '@tradew/ai-core';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { LeaderElectionService } from '../common/leader-election';
import { isTradingDay } from '../discipline/market-calendar';
import { MarketPriceService } from './market-price.service';
import type { FeedHealth, FeedHealthRead } from './feed-health';

const HEALTH_JOB = 'feed-health-watch';

/** How often the feed's own health is read. */
const DEFAULT_WATCH_MS = 30_000;

/**
 * IST session bounds, in minutes from midnight — 09:15 to 15:30.
 *
 * Taken from the API's OWN calendar and never from the bridge's `marketOpen`
 * flag. `feedFreshness` returns `marketOpen: false` when the bridge is
 * unreachable, so an alert gated on the bridge's answer would be silenced by
 * exactly the fault it exists to report. Alerting on `unreachable`
 * unconditionally has the opposite failure — it would fire every night, when
 * the stack is legitimately off.
 */
const SESSION_OPEN_MINUTE = 9 * 60 + 15;
const SESSION_CLOSE_MINUTE = 15 * 60 + 30;

/**
 * How stale an index tick may get, during an open session, before a human is
 * told.
 *
 * ## Deliberately NOT the execution gate's 15 seconds
 *
 * `DEFAULT_MAX_QUOTE_AGE_MS` answers "may the agent act on this price", and 15
 * seconds is right for that: a stale price is a reason to refuse one trade,
 * and refusing is free. This answers "should a human be interrupted", where
 * being wrong is not free — a single late tick in a quiet minute is not an
 * outage, and an alert that cries wolf is an alert nobody reads.
 *
 * Two minutes, because the bridge re-broadcasts on a 30-second heartbeat even
 * when nothing ticks. Four missed heartbeats is no longer a quiet instrument.
 *
 * The two numbers are different on purpose. Pointing one at the other would
 * make a trade gate and an alarm threshold move together, which is how an
 * alarm ends up tuned by a decision nobody connected to it.
 */
const DEFAULT_STALE_ALERT_MS = 120_000;

/**
 * Grace after this process starts before anything is reported.
 *
 * The bridge's socket takes a moment to connect and its first ticks a moment
 * to arrive, so a restart passes briefly through `disconnected` and `silent`
 * on its way to healthy. Alerting on that would make every deploy page
 * somebody.
 */
const DEFAULT_STARTUP_GRACE_MS = 90_000;

export interface FeedHealthStatus {
  /** The last reading, or null before the first one. */
  read: (FeedHealthRead & { at: string }) | null;
  /** The state currently being reported as a fault, if any. */
  alerting: FeedHealth | null;
  /** When the current episode began. */
  alertingSince: string | null;
  watchMs: number;
  staleAlertMs: number;
  /** Whether the API's own calendar says the session is open right now. */
  sessionOpen: boolean;
}

/**
 * Watches the feed's health and says something ONCE when it breaks.
 *
 * ## Why this is its own timer
 *
 * The obvious homes were the execution loops, and both are wrong: each is
 * gated on its own enable flag (`PAPER_EXECUTION_ENABLED`,
 * `AUTONOMOUS_EXECUTION_ENABLED`), and a dead feed matters whether or not
 * anything is trading on it. A health check that only runs when trading is
 * enabled cannot tell you why trading is not happening.
 *
 * ## No new table, and no outward channel
 *
 * `Notification` is per-user and requires a `userId`; a feed outage belongs to
 * nobody in particular, and inventing a recipient for it would be the wrong
 * shape. There is also no mail or push path for operational alerts, and adding
 * one is a decision about where an operator wants to be woken, not a detail of
 * this change.
 *
 * So the alert is `logger.error` plus state the console reads. That is a real
 * improvement on what existed — nothing said anything at all — and it is
 * honest about its reach: it surfaces in the log and on the page, and it will
 * not reach a phone. Wiring an outward channel is a separate, deliberate step.
 *
 * ## Once per EPISODE
 *
 * The state is true on every poll for as long as it lasts. Logging it per poll
 * would bury the transition that matters under its own repetition. One line
 * when it breaks, one when it recovers, with the duration.
 */
@Injectable()
export class FeedHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FeedHealthService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /**
   * Set at CONSTRUCTION, not in `onModuleInit`.
   *
   * Nest constructs this at process start, so construction is the moment the
   * grace should run from. Setting it when the timer starts left it at 0 for
   * any caller that reached `check()` another way — and 0 means "the grace
   * expired in 1970", which is the unsafe direction: it would report a feed
   * that is merely still connecting.
   */
  private startedAt = Date.now();
  private last: (FeedHealthRead & { at: string }) | null = null;
  private alerting: FeedHealth | null = null;
  private alertingSince: number | null = null;

  constructor(
    private readonly marketPrice: MarketPriceService,
    private readonly leader: LeaderElectionService,
  ) {}

  private get watchMs(): number {
    return Number(process.env.FEED_HEALTH_WATCH_MS ?? DEFAULT_WATCH_MS);
  }
  private get staleAlertMs(): number {
    return Number(process.env.FEED_STALE_ALERT_MS ?? DEFAULT_STALE_ALERT_MS);
  }
  private get startupGraceMs(): number {
    return Number(process.env.FEED_HEALTH_STARTUP_GRACE_MS ?? DEFAULT_STARTUP_GRACE_MS);
  }

  onModuleInit(): void {
    if ((process.env.FEED_HEALTH_WATCH_ENABLED ?? 'true').toLowerCase() === 'false') {
      this.logger.warn('feed-health watch is disabled (FEED_HEALTH_WATCH_ENABLED=false) — nothing will report a dead feed.');
      return;
    }
    this.leader.register(HEALTH_JOB);
    this.timer = setInterval(() => void this.tick(), this.watchMs);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(now: Date = new Date()): Promise<void> {
    if (!this.leader.isLeader(HEALTH_JOB)) return;
    if (this.running) return;
    this.running = true;
    try {
      const read = await this.check(now);
      // `ok` means the CHECK ran; the feed's own state is in the detail, and the
      // connection telemetry is where a dead feed turns red.
      emitHeartbeat('api.feed-health', 'ok', { detail: `feed ${read.health}: ${read.detail}`.slice(0, 280) });
    } catch (err) {
      // A health check that can throw into a timer is a health check that stops
      // reporting at the first hiccup.
      this.logger.warn(`feed-health check failed: ${(err as Error).message}`);
      emitHeartbeat('api.feed-health', 'error', { error: (err as Error).message });
    } finally {
      this.running = false;
    }
  }

  /**
   * One reading, and the decision about whether it is worth saying.
   *
   * `now` is injectable so the session window and the episode behaviour can be
   * asserted without waiting for a market to open.
   */
  async check(now: Date = new Date()): Promise<FeedHealthRead> {
    const read = await this.marketPrice.feedHealth(now, this.staleAlertMs);
    this.last = { ...read, at: now.toISOString() };

    // A fault only DURING an open session. Outside one, every state below
    // `ticking` is the normal condition of a stack that is off or a market
    // that is shut, and reporting it would train the operator to ignore this.
    const faulty = read.health !== 'ticking' && this.sessionOpen(now);
    const withinGrace = Date.now() - this.startedAt < this.startupGraceMs;

    if (faulty && !withinGrace) {
      if (this.alerting !== read.health) {
        // A CHANGE of state is worth a line even mid-episode: silent becoming
        // disconnected is new information about the cause.
        this.alerting = read.health;
        this.alertingSince ??= now.getTime();
        this.logger.error(`MARKET FEED ${read.health.toUpperCase()} during an open session. ${read.detail}`);
      }
      return read;
    }

    if (this.alerting != null && !faulty) {
      const heldFor = this.alertingSince == null ? null : Math.round((now.getTime() - this.alertingSince) / 1000);
      this.logger.log(
        `market feed recovered to ${read.health}${heldFor == null ? '' : ` after ${heldFor}s`}. ${read.detail}`,
      );
      this.alerting = null;
      this.alertingSince = null;
    }
    return read;
  }

  /** The API's own calendar, never the bridge's flag. See `SESSION_OPEN_MINUTE`. */
  private sessionOpen(now: Date): boolean {
    if (!isTradingDay(now)) return false;
    const ist = new Date(now.getTime() + 330 * 60_000);
    const minuteOfDay = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    return minuteOfDay >= SESSION_OPEN_MINUTE && minuteOfDay < SESSION_CLOSE_MINUTE;
  }

  /** What the console reads. Side-effect free: nothing here polls or alerts. */
  status(now: Date = new Date()): FeedHealthStatus {
    return {
      read: this.last,
      alerting: this.alerting,
      alertingSince: this.alertingSince == null ? null : new Date(this.alertingSince).toISOString(),
      watchMs: this.watchMs,
      staleAlertMs: this.staleAlertMs,
      sessionOpen: this.sessionOpen(now),
    };
  }
}
