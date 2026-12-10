import { describe, expect, it } from 'vitest';
import { startOfIstDay, todayIstSessionEnd } from './ist-time.util';

/**
 * The IST day boundary has to be the SAME instant every time it is asked for.
 *
 * It was not. `istOffsetMs` measures its zone offset by round-tripping `now`
 * through `toLocaleString`, which has no milliseconds — so the offset carried
 * `now`'s millisecond count and every boundary derived from it landed that
 * many milliseconds late. The value therefore changed from call to call, and
 * `PortfolioService.summary` calls it twice: once for today's realized P&L
 * and once for today's charges. The two windows began up to 999ms apart, so a
 * fill in that sliver could be charged against Today's P&L without its P&L
 * being counted, or the reverse. Caught by the paired-window assertion in
 * daily-pnl-wiring.spec.ts.
 */
describe('startOfIstDay', () => {
  it('returns the same instant when called twice in a row', () => {
    // The property that matters: two reads inside one request agree. Looped
    // because the defect only showed when the millisecond count changed
    // between calls, which a single pair can miss.
    for (let i = 0; i < 200; i++) {
      expect(startOfIstDay().getTime()).toBe(startOfIstDay().getTime());
    }
  });

  it('lands on a whole minute, as a real IST midnight does', () => {
    // IST is UTC+5:30 — a whole-minute offset — so midnight there is a whole
    // minute here. Any sub-second part is the bug, not the clock.
    const at = startOfIstDay();
    expect(at.getUTCMilliseconds()).toBe(0);
    expect(at.getUTCSeconds()).toBe(0);
  });

  it('is 18:30 UTC, i.e. 00:00 IST', () => {
    const at = startOfIstDay();
    expect(at.getUTCHours()).toBe(18);
    expect(at.getUTCMinutes()).toBe(30);
  });

  it('is in the past, and less than a day ago', () => {
    const ago = Date.now() - startOfIstDay().getTime();
    expect(ago).toBeGreaterThanOrEqual(0);
    expect(ago).toBeLessThan(24 * 60 * 60 * 1000);
  });
});

describe('todayIstSessionEnd', () => {
  it('lands on a whole minute too — 15:30 IST is 10:00 UTC', () => {
    // Same root cause, same fix: this is the instant DAY-validity orders
    // expire at, and it was also drifting by the current millisecond.
    const at = todayIstSessionEnd();
    expect(at.getUTCMilliseconds()).toBe(0);
    expect(at.getUTCSeconds()).toBe(0);
    expect(at.getUTCHours()).toBe(10);
    expect(at.getUTCMinutes()).toBe(0);
  });

  it('is in the future, so an order is never created already expired', () => {
    expect(todayIstSessionEnd().getTime()).toBeGreaterThan(Date.now());
  });
});
