import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAIN_POLL_MS, __resetChainStore, chainKey, legFor, subscribeChain } from './optionChainStore';

// `vi.hoisted` because `vi.mock` is lifted above every import, including the
// `const` the factory would otherwise close over.
const { fetchDhanOptionChain } = vi.hoisted(() => ({ fetchDhanOptionChain: vi.fn() }));
vi.mock('../dhanLiveFeed', () => ({ fetchDhanOptionChain }));

/**
 * The store is the whole point of the fix, so the properties that make it one
 * are asserted rather than assumed.
 *
 * The defect was never a cadence. It was that the chart, the Option Chain
 * table and the blotter row each ran their own timer against the same series,
 * so the three were permanently out of phase and showed up to three different
 * premiums for one strike. What has to be true now is that N readers of one
 * series produce ONE fetch and are handed the SAME object.
 */

function chain(ltp: number) {
  const leg = {
    ltp,
    previousClose: 100,
    oi: 1,
    previousOi: 1,
    volume: 1,
    previousVolume: 1,
    iv: 10,
    bid: ltp - 0.05,
    ask: ltp + 0.05,
    delta: null,
    theta: null,
    gamma: null,
    vega: null,
  };
  return { spot: 26097.4, strikes: [{ strike: 26050, ce: leg, pe: { ...leg, ltp: ltp / 2 } }] };
}

/** Lets the mocked fetch's promise settle between fake-timer advances.
 *  `setImmediate` is itself faked here, so the microtask queue is drained
 *  through the fake clock rather than around it. */
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  fetchDhanOptionChain.mockReset();
});

afterEach(() => {
  __resetChainStore();
  vi.useRealTimers();
});

describe('subscribeChain', () => {
  it('fetches one series once however many readers it has', async () => {
    fetchDhanOptionChain.mockResolvedValue(chain(93.75));
    const chart = vi.fn();
    const blotter = vi.fn();
    const table = vi.fn();

    const offs = [
      subscribeChain('NIFTY', '2026-12-08', chart),
      subscribeChain('NIFTY', '2026-12-08', blotter),
      subscribeChain('nifty', '2026-12-08', table), // same series, different casing
    ];
    await flush();

    // Three readers, one request — and one timer, so they cannot drift.
    expect(fetchDhanOptionChain).toHaveBeenCalledTimes(1);
    offs.forEach((off) => off());
  });

  it('hands every reader the identical chain object', async () => {
    fetchDhanOptionChain.mockResolvedValue(chain(93.75));
    const seen: unknown[] = [];
    const offs = [
      subscribeChain('NIFTY', '2026-12-08', (c) => c && seen.push(c)),
      subscribeChain('NIFTY', '2026-12-08', (c) => c && seen.push(c)),
    ];
    await flush();

    expect(seen).toHaveLength(2);
    // Not "equal": the SAME object. This is what makes the chart's premium and
    // the position's mark one number rather than two that agree for now.
    expect(seen[0]).toBe(seen[1]);
    offs.forEach((off) => off());
  });

  it('keeps separate series apart', async () => {
    fetchDhanOptionChain.mockResolvedValue(chain(93.75));
    const off1 = subscribeChain('NIFTY', '2026-12-08', () => {});
    const off2 = subscribeChain('BANKNIFTY', '2026-12-08', () => {});
    const off3 = subscribeChain('NIFTY', '2026-12-15', () => {});
    await flush();
    expect(fetchDhanOptionChain).toHaveBeenCalledTimes(3);
    off1();
    off2();
    off3();
  });

  it('re-reads on its own cadence and pushes each new chain', async () => {
    fetchDhanOptionChain.mockResolvedValue(chain(93.75));
    const reader = vi.fn();
    const off = subscribeChain('NIFTY', '2026-12-08', reader);
    await flush();

    await vi.advanceTimersByTimeAsync(CHAIN_POLL_MS);
    await flush();
    await vi.advanceTimersByTimeAsync(CHAIN_POLL_MS);
    await flush();

    expect(fetchDhanOptionChain).toHaveBeenCalledTimes(3);
    off();
  });

  it('does not stack requests while one is still out', async () => {
    // A bridge cache miss can hold a response for its ~3.1s upstream gap —
    // measured at 3.7s against the live bridge. Without the in-flight guard a
    // 1s timer would have three requests out at once on one key.
    let resolve!: (v: unknown) => void;
    fetchDhanOptionChain.mockReturnValue(new Promise((r) => (resolve = r)));
    const off = subscribeChain('NIFTY', '2026-12-08', () => {});
    await flush();

    await vi.advanceTimersByTimeAsync(CHAIN_POLL_MS * 3);
    await flush();
    expect(fetchDhanOptionChain).toHaveBeenCalledTimes(1);

    resolve(chain(93.75));
    off();
  });

  it('publishes an empty answer instead of holding the last good chain', async () => {
    fetchDhanOptionChain.mockResolvedValueOnce(chain(93.75));
    const reader = vi.fn();
    const off = subscribeChain('NIFTY', '2026-12-08', reader);
    await flush();
    expect(reader).toHaveBeenLastCalledWith(expect.objectContaining({ spot: 26097.4 }), true);

    // The bridge already falls back to its OWN last-good chain with live ticks
    // overlaid, so a null here means it could produce nothing at all. Holding
    // the previous chain on top of that would let a dead feed keep overriding
    // an open position's mark with a price from minutes ago.
    fetchDhanOptionChain.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(CHAIN_POLL_MS);
    await flush();
    expect(reader).toHaveBeenLastCalledWith(null, true);
    off();
  });

  it('distinguishes "nothing yet" from "the bridge says there is none"', async () => {
    // Collapsing these is how a dead feed renders as a spinner that never
    // resolves — see ChainListener.
    let resolve!: (v: unknown) => void;
    fetchDhanOptionChain.mockReturnValue(new Promise((r) => (resolve = r)));
    const reader = vi.fn();
    const off = subscribeChain('NIFTY', '2026-12-08', reader);
    expect(reader).toHaveBeenCalledWith(null, false);

    resolve(null);
    await flush();
    expect(reader).toHaveBeenLastCalledWith(null, true);
    off();
  });

  it('treats a chain with no strikes as no chain', async () => {
    fetchDhanOptionChain.mockResolvedValue({ spot: 26097.4, strikes: [] });
    const reader = vi.fn();
    const off = subscribeChain('NIFTY', '2026-12-08', reader);
    await flush();
    expect(reader).toHaveBeenLastCalledWith(null, true);
    off();
  });

  it('survives a poll that throws', async () => {
    fetchDhanOptionChain.mockRejectedValue(new Error('bridge down'));
    const reader = vi.fn();
    const off = subscribeChain('NIFTY', '2026-12-08', reader);
    await flush();
    expect(reader).toHaveBeenLastCalledWith(null, true);

    // The interval must still be alive, or one bad poll ends the feed.
    fetchDhanOptionChain.mockResolvedValue(chain(93.75));
    await vi.advanceTimersByTimeAsync(CHAIN_POLL_MS);
    await flush();
    expect(reader).toHaveBeenLastCalledWith(expect.objectContaining({ spot: 26097.4 }), true);
    off();
  });

  it('stops polling once the last reader leaves', async () => {
    fetchDhanOptionChain.mockResolvedValue(chain(93.75));
    const off1 = subscribeChain('NIFTY', '2026-12-08', () => {});
    const off2 = subscribeChain('NIFTY', '2026-12-08', () => {});
    await flush();
    expect(fetchDhanOptionChain).toHaveBeenCalledTimes(1);

    off1();
    await vi.advanceTimersByTimeAsync(CHAIN_POLL_MS);
    await flush();
    expect(fetchDhanOptionChain).toHaveBeenCalledTimes(2); // one reader left, still live

    off2();
    await vi.advanceTimersByTimeAsync(CHAIN_POLL_MS * 5);
    await flush();
    expect(fetchDhanOptionChain).toHaveBeenCalledTimes(2); // nobody left, nothing fetched
  });

  it('drops the cached chain with the last reader, so a reopened panel cannot paint a stale session', async () => {
    fetchDhanOptionChain.mockResolvedValue(chain(93.75));
    const off = subscribeChain('NIFTY', '2026-12-08', () => {});
    await flush();
    off();

    const reopened = vi.fn();
    const off2 = subscribeChain('NIFTY', '2026-12-08', reopened);
    // `settled` false, not true: a reopened panel shows "loading", not
    // "unavailable", because nothing has been asked yet.
    expect(reopened).toHaveBeenCalledWith(null, false);
    off2();
  });
});

describe('legFor', () => {
  const c = chain(93.75);

  it('finds the leg a position names', () => {
    expect(legFor(c, 26050, 'CE')?.leg.ltp).toBe(93.75);
    expect(legFor(c, 26050, 'PE')?.leg.ltp).toBe(93.75 / 2);
  });

  it('tolerates float strikes', () => {
    expect(legFor(c, 26050.0000001, 'CE')?.leg.ltp).toBe(93.75);
  });

  it('returns null rather than a neighbouring strike', () => {
    expect(legFor(c, 26100, 'CE')).toBeNull();
    expect(legFor(null, 26050, 'CE')).toBeNull();
  });
});

describe('chainKey', () => {
  it('collapses the spellings the chart and the blotter arrive with', () => {
    expect(chainKey('nifty', '2026-12-08')).toBe(chainKey(' NIFTY ', ' 2026-12-08 '));
  });
});
