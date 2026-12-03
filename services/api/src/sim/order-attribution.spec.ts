import { describe, expect, it } from 'vitest';
import { attributeOrder } from './order-attribution';

const profile = { name: 'NIFTY alpha', agent: 'sentinel-alpha' };

describe('attributeOrder', () => {
  it('labels an order with no intent links as manual', () => {
    expect(attributeOrder({ executionIntentId: null, exitOfIntentId: null })).toEqual({
      source: 'MANUAL',
      agent: null,
      profileName: null,
      role: null,
      exitReason: null,
    });
  });

  it('labels an agent entry with the agent and profile that produced it', () => {
    const a = attributeOrder({ executionIntentId: 'i1', exitOfIntentId: null, entryIntent: { profile } });
    expect(a).toMatchObject({ source: 'AGENT', agent: 'sentinel-alpha', profileName: 'NIFTY alpha', role: 'ENTRY', exitReason: null });
  });

  it('labels an agent exit and carries the reason the agent recorded', () => {
    const a = attributeOrder({
      executionIntentId: null,
      exitOfIntentId: 'i1',
      exitIntent: { profile, outcome: { exitReason: 'SQUARE_OFF' } },
    });
    expect(a).toMatchObject({ source: 'AGENT', role: 'EXIT', exitReason: 'SQUARE_OFF' });
  });

  it('does not present PENDING as an exit reason', () => {
    const a = attributeOrder({
      executionIntentId: null,
      exitOfIntentId: 'i1',
      exitIntent: { profile, outcome: { exitReason: 'PENDING' } },
    });
    expect(a.exitReason).toBeNull();
  });

  it('still marks an agent order when the intent relation was not loaded', () => {
    const a = attributeOrder({ executionIntentId: 'i1', exitOfIntentId: null });
    expect(a).toMatchObject({ source: 'AGENT', agent: null, role: 'ENTRY' });
  });

  it('treats an order that closes an intent as an exit even if it also has an entry link', () => {
    const a = attributeOrder({ executionIntentId: 'i2', exitOfIntentId: 'i1' });
    expect(a.role).toBe('EXIT');
  });
});


describe('an order that only NAMES its agent', () => {
  /**
   * The autonomous brain does not model a decision as an ExecutionIntent — it
   * records an AutonomousTrade — so neither intent link is ever set on its
   * orders. Every order from the path that has actually been filling orders
   * was therefore labelled MANUAL. `Order.placedByAgent` is the only statement
   * of agency that path makes.
   */

  it('is attributed to that agent', () => {
    const a = attributeOrder({
      executionIntentId: null,
      exitOfIntentId: null,
      placedByAgent: 'autonomous-brain',
    });
    expect(a).toMatchObject({ source: 'AGENT', agent: 'autonomous-brain' });
  });

  it('claims no role, because the order side is not the trade side', () => {
    // A long option is opened by BUYing and closed by SELLing, but inferring
    // that here would be a guess presented as a fact — the brain's own trade
    // row holds which side this is.
    const a = attributeOrder({
      executionIntentId: null,
      exitOfIntentId: null,
      placedByAgent: 'autonomous-brain',
    });
    expect(a.role).toBeNull();
    expect(a.profileName).toBeNull();
    expect(a.exitReason).toBeNull();
  });

  it('never overrides an intent link, so the two cannot disagree', () => {
    // The links are the structural fact. The name is consulted only when there
    // is no link to contradict it.
    const entry = attributeOrder({
      executionIntentId: 'intent-1',
      exitOfIntentId: null,
      placedByAgent: 'something-else',
      entryIntent: { profile: { name: 'NIFTY alpha', agent: 'sentinel-alpha' } },
    });
    expect(entry).toMatchObject({ source: 'AGENT', agent: 'sentinel-alpha', role: 'ENTRY' });
  });

  it('is still MANUAL with no link and no agent', () => {
    expect(attributeOrder({ executionIntentId: null, exitOfIntentId: null })).toMatchObject({
      source: 'MANUAL',
      agent: null,
    });
    expect(
      attributeOrder({ executionIntentId: null, exitOfIntentId: null, placedByAgent: null }),
    ).toMatchObject({ source: 'MANUAL' });
  });
});
