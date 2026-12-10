import { describe, expect, it } from 'vitest';
import { NAV_ITEMS, RAIL_ITEMS } from './nav-config';

/**
 * The sidebar rail is a product decision, so it gets a test rather than a
 * filter nobody can see.
 *
 * On 2026-12-10 the owner asked for Universe, Orders, Positions and Reports to
 * come out of the rail. They were marked `hidden` instead of being deleted,
 * because `NAV_ITEMS` is the single source that the top bar's page title, the
 * search palette and `lib/assistant/destinations.ts` all read — deleting a row
 * is exactly how Crypto silently lost its voice command once before (see the
 * note at the top of destinations.ts). These tests pin both halves of that:
 * out of the rail, still in the registry.
 */
describe('the sidebar rail', () => {
  const HIDDEN = ['/universe', '/orders', '/positions', '/reports'];

  it('leaves out the four routes that are no longer tabs', () => {
    for (const href of HIDDEN) {
      expect(
        RAIL_ITEMS.some((i) => i.href === href),
        `${href} is back in the sidebar rail`,
      ).toBe(false);
    }
  });

  it('keeps those routes in NAV_ITEMS, flagged hidden, so nothing else loses them', () => {
    for (const href of HIDDEN) {
      const item = NAV_ITEMS.find((i) => i.href === href);
      expect(item, `${href} was deleted from NAV_ITEMS, not hidden`).toBeDefined();
      expect(item!.hidden).toBe(true);
    }
  });

  it('still renders every other entry, in the order the config declares', () => {
    expect(RAIL_ITEMS.map((i) => i.href)).toEqual(
      NAV_ITEMS.filter((i) => !HIDDEN.includes(i.href)).map((i) => i.href),
    );
  });

  it('renders the rail in both groups', () => {
    expect(RAIL_ITEMS.filter((i) => i.group === 'primary').length).toBeGreaterThan(0);
    expect(RAIL_ITEMS.filter((i) => i.group === 'secondary').map((i) => i.href)).toEqual(['/profile']);
  });
});
