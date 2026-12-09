'use client';

import type { ReactNode } from 'react';

/**
 * A headline that links to its publisher — or doesn't, honestly.
 *
 * ── WHY THIS EXISTS ───────────────────────────────────────────────────────
 *
 * `NewsItem.url` became nullable when Dhan's news API was added as a source:
 * it returns a headline and a body with no permalink to anything. Three
 * surfaces render headlines (the dashboard card, the terminal panel and the
 * /news page) and all three wrote `<a href={n.url}>`.
 *
 * With a null that renders as `<a>` with no `href`, which is not an inert
 * element: it is still focusable in some engines, it still looks like a link
 * under every one of these components' `hover:text-teal` classes, and a click
 * does nothing. "Looks clickable, isn't" is a worse outcome than "plainly not
 * a link", and it would have appeared only on Dhan items — the ones least
 * likely to be in front of whoever tested the change.
 *
 * So the decision lives in one place: a real anchor when there is somewhere to
 * go, a plain `<div>` with the same layout classes when there is not. The
 * hover affordance is dropped with the href, because the two are the same
 * claim.
 */
export function HeadlineLink({
  url,
  className,
  linkClassName,
  children,
}: {
  url: string | null;
  /** Layout classes that apply either way. */
  className?: string;
  /** Classes that are only true when it IS a link (hover, focus ring). */
  linkClassName?: string;
  children: ReactNode;
}) {
  if (!url) {
    return <div className={className}>{children}</div>;
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className={[className, linkClassName].filter(Boolean).join(' ')}
    >
      {children}
    </a>
  );
}
