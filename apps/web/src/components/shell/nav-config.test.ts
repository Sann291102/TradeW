import { describe, expect, it } from 'vitest';
import { NAV_ALIASES, NAV_ITEMS } from './nav-config';

/**
 * Four pages were removed on 2026-12-10 at the owner's request: Universe,
 * Orders, Positions and Reports. This file is the record of what that removal
 * has to keep true.
 *
 * It came out of the step before it. The tabs were taken out of the rail first
 * while the pages stayed, and the one danger in either step is the same:
 * `NAV_ITEMS` is the single source the top bar's page title, the Cmd-K search
 * palette and `lib/assistant/destinations.ts` all read, so a row that
 * disappears from it with nothing put in its place takes a capability with it
 * silently — see the note at the top of destinations.ts for the day that
 * happened to Crypto. Here the replacement is `NAV_ALIASES`, whose every key
 * `destinations.test.ts` asserts the assistant can still reach.
 */
describe('the four removed pages', () => {
  const REMOVED = ['/universe', '/orders', '/positions', '/reports'];

  it('are gone from the sidebar', () => {
    for (const href of REMOVED) {
      expect(
        NAV_ITEMS.some((i) => i.href === href),
        `${href} is back in the sidebar`,
      ).toBe(false);
    }
  });

  it('each still names a live destination, so no word stops working', () => {
    for (const href of REMOVED) {
      expect(NAV_ALIASES[href], `${href} redirects nowhere`).toBeDefined();
    }
  });

  it('sends Orders and Positions to Portfolio, which owns both sections', () => {
    expect(NAV_ALIASES['/orders']).toBe('/portfolio');
    expect(NAV_ALIASES['/positions']).toBe('/portfolio');
  });

  it('sends Reports to the card its CSV exports moved into', () => {
    expect(NAV_ALIASES['/reports']).toBe('/settings/privacy#data-export');
  });

  it('points every alias at a route that is still a nav item or a settings page', () => {
    // Guards the dead-end case: an alias whose destination was itself removed.
    const live = new Set(NAV_ITEMS.map((i) => i.href));
    for (const [from, to] of Object.entries(NAV_ALIASES)) {
      const base = to.split(/[?#]/)[0];
      expect(
        live.has(base) || base.startsWith('/settings/'),
        `${from} points at ${to}, which is not a live destination`,
      ).toBe(true);
    }
  });
});

describe('the sidebar itself', () => {
  it('still renders both groups, Profile last', () => {
    expect(NAV_ITEMS.filter((i) => i.group === 'primary').length).toBeGreaterThan(0);
    expect(NAV_ITEMS.filter((i) => i.group === 'secondary').map((i) => i.href)).toEqual(['/profile']);
  });

  it('lists every page exactly once', () => {
    const hrefs = NAV_ITEMS.map((i) => i.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });
});
