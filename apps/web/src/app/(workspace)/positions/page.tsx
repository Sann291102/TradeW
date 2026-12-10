import { redirect } from 'next/navigation';

/**
 * Positions, like Orders next door, was `/portfolio` opened on one of its own
 * sections rather than a workspace of its own. Removed as a route on
 * 2026-12-10 with the sidebar entry.
 *
 * The positions themselves are untouched: Portfolio → Positions renders the
 * same `PositionsSection`, off the same `/sim/positions` poll, with the same
 * live marks. This file redirects so an old link still lands somewhere true.
 */
export default function PositionsPage() {
  redirect('/portfolio');
}
