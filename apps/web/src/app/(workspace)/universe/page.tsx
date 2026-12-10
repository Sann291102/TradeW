import { redirect } from 'next/navigation';

/**
 * Universe was removed as a page on 2026-12-10, at the owner's request.
 *
 * It was the instrument CATALOGUE — "what exists, on which venue, in which
 * currency", paginated over roughly 10^5 instruments — and nothing replaces
 * it. Markets, where this now lands, is a different thing: a live board for a
 * few hundred tracked symbols. Anyone who used the catalogue browser has lost
 * it; that was the instruction, and this comment is not going to dress it up
 * as a consolidation.
 *
 * What went with it: `UniverseClient.tsx`,
 * `components/universe/UniverseExplorer.tsx` and `lib/universe.ts` (the client
 * for `/universe/search|facets|stats|ref`). All four are archived verbatim —
 * see the archive's `apps-web-pages-removed-2026-12-10/` entry.
 *
 * The SERVER side is untouched and still runs: `services/api/src/universe`
 * still serves those endpoints and `services/market-data` still syncs the
 * catalogue into the instrument tables. What is true as of this change is that
 * `apps/web` no longer calls any of them — this page held the only client.
 *
 * A redirect rather than a deletion, the same way `/crypto` and `/forex`
 * redirect: the URL has been linked and bookmarked, and the nearest honest
 * destination beats a 404.
 */
export default function UniversePage() {
  redirect('/markets');
}
