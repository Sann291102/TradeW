'use client';

import { useRouter } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import { Badge, panelSlide } from '@tradew/ui';
import { useWorkspaceStore, NOTIFICATION_CATEGORY_TONE } from '@/lib/store/workspaceStore';
import { useMarkAllNotificationsRead, useMarkNotificationRead } from '@/lib/query/useNotifications';
import { alertRMultiple, alertTier } from '@/lib/sentinel/alertTier';
import { formatRMultiple } from '@/lib/sentinel/watchModel';
import { CloseIcon, InboxIcon } from './icons';

function notificationLink(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const link = (metadata as { link?: unknown }).link;
  return typeof link === 'string' && link.startsWith('/') ? link : null;
}

/**
 * Notification Center (Milestone 3 §10) — the Trade/Sentinel/Learning/Research/
 * Portfolio/Broker/Announcement notification drawer.
 *
 * Reads the workspace store, which `NotificationSync` keeps in step with the
 * real backend (services/api `/notifications`) — the bell badge, this drawer
 * and the `/notifications` page are all one store slice, never three copies.
 * Read actions update the store optimistically AND persist to the API so a
 * mark-read survives reload; the mute toggle silences the TradeW arrival chime.
 */
export function NotificationCenter() {
  const router = useRouter();
  const open = useWorkspaceStore((s) => s.notificationCenterOpen);
  const setOpen = useWorkspaceStore((s) => s.setNotificationCenterOpen);
  const notifications = useWorkspaceStore((s) => s.notifications);
  const markRead = useWorkspaceStore((s) => s.markNotificationRead);
  const markAllRead = useWorkspaceStore((s) => s.markAllNotificationsRead);
  const markReadMutation = useMarkNotificationRead();
  const markAllMutation = useMarkAllNotificationsRead();
  const muted = useWorkspaceStore((s) => s.notificationsMuted);
  const toggleMuted = useWorkspaceStore((s) => s.toggleNotificationsMuted);
  const unread = notifications.filter((n) => !n.read).length;

  const handleRead = (id: string, link: string | null) => {
    markRead(id);
    markReadMutation.mutate(id);
    if (link) {
      setOpen(false);
      router.push(link);
    }
  };
  const handleAllRead = () => {
    markAllRead();
    markAllMutation.mutate();
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.button
            type="button"
            aria-label="Close notifications"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-[90] bg-black/40"
          />
          <motion.aside
            role="dialog"
            aria-label="Notifications"
            variants={panelSlide}
            initial="hidden"
            animate="visible"
            exit="exit"
            className="fixed bottom-0 right-0 top-14 z-[95] flex w-full max-w-sm flex-col overflow-hidden border-l border-border bg-card shadow-card"
          >
            <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3">
              <InboxIcon className="h-4 w-4 text-teal" />
              <h2 className="text-sm font-bold text-text">Notifications</h2>
              {unread > 0 && (
                <Badge tone="negative" className="px-1.5 py-0 text-[9px]">
                  {unread} new
                </Badge>
              )}
              <button
                type="button"
                onClick={handleAllRead}
                disabled={unread === 0}
                className="ml-auto text-[11px] font-semibold text-teal hover:underline disabled:pointer-events-none disabled:text-faint disabled:no-underline"
              >
                Mark all read
              </button>
              <button
                type="button"
                onClick={toggleMuted}
                aria-pressed={muted}
                title={muted ? 'Notification sound is off' : 'Notification sound is on'}
                className="text-[11px] font-semibold text-muted hover:text-text"
              >
                {muted ? 'Sound off' : 'Sound on'}
              </button>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setOpen(false)}
                className="rounded-lg p-1 text-muted hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </header>

            <ul className="min-h-0 flex-1 divide-y divide-border overflow-y-auto">
              {notifications.map((n) => {
                // A Sentinel alert's tier says whether this is worth looking at
                // now; anything else keeps the plain category pill it always had.
                const tier = alertTier(n);
                const r = tier ? alertRMultiple(n) : null;
                const link = notificationLink(n.metadata);
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      onClick={() => handleRead(n.id, link)}
                      className="flex w-full flex-col items-start gap-1 px-4 py-3 text-left transition-colors duration-micro hover:bg-hover"
                    >
                      <div className="flex w-full items-center gap-2">
                        <Badge
                          tone={tier ? tier.tone : NOTIFICATION_CATEGORY_TONE[n.category]}
                          className="px-1.5 py-0 text-[9px]"
                        >
                          {tier ? tier.label.toUpperCase() : n.category.toUpperCase()}
                        </Badge>
                        {r !== null && (
                          <span className="font-mono text-[10px] font-bold text-muted">{formatRMultiple(r)}</span>
                        )}
                        {!n.read && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-teal" />}
                        <span className="ml-auto text-[10px] text-faint">{n.time}</span>
                      </div>
                      <div className="text-xs font-semibold text-text">{n.title}</div>
                      <div className="text-[11px] text-muted">{n.body}</div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
