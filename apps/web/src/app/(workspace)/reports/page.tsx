import { redirect } from 'next/navigation';

/**
 * Reports was removed as a page on 2026-12-10, at the owner's request — but
 * the one real thing it did was NOT removed with it.
 *
 * The page never had a reporting service behind it (no report definitions, no
 * generation job, no stored artefacts, and it said so). What it genuinely
 * offered was four CSV downloads built in the browser from endpoints the
 * account can already read: order book, executed fills, open positions and
 * holdings. Those four moved, intact, into Settings → Privacy → Export your
 * data, next to the JSON account export that was always there — which is where
 * both of this app's links to Reports already pointed people anyway.
 *
 * So this redirect carries the anchor: anyone arriving on an old /reports link
 * lands on the exports themselves, not on a page that lists them.
 * `ReportsClient.tsx` is archived verbatim under the archive's
 * `apps-web-pages-removed-2026-12-10/` entry.
 */
export default function ReportsPage() {
  redirect('/settings/privacy#data-export');
}
