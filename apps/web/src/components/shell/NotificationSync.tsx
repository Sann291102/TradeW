'use client';

import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { API_URL, getToken } from '@/lib/api';
import { useSessionStore } from '@/lib/store/sessionStore';
import { useWorkspaceStore } from '@/lib/store/workspaceStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { playNotificationSound } from '@/lib/notificationSound';
import { useNotifications } from '@/lib/query/useNotifications';
import { qk } from '@/lib/query/keys';

/**
 * Keeps the workspace store's notification list in sync with the real backend
 * (services/api `/notifications`) and rings the TradeW mark when something new
 * genuinely arrives.
 *
 * Renders nothing — it is a headless effect host mounted once in AppFrame, next
 * to the other shell-level singletons. Both the top-bar bell badge and the
 * NotificationCenter drawer read the same store slice, so writing here updates
 * every surface at once; there is deliberately no second copy of this polling.
 *
 * WHY POLL, NOT SSE (yet)
 * `/notifications` is a plain REST list today. A 30s poll is enough for the
 * event classes this carries (order fills, Sentinel observations, EOD summary)
 * and adds no server-side streaming to operate. The seam is isolated: swapping
 * to the admin-style SSE stream later means changing only this file.
 *
 * THE "no chime for the backlog" RULE
 * On the first successful load after sign-in we seed the seen-set WITHOUT
 * sounding — otherwise every unread notification waiting in the account would
 * fire the chime at once on login. Only ids that appear in a LATER poll are
 * treated as new and allowed to ring.
 */
export function NotificationSync() {
  const status = useSessionStore((s) => s.status);
  const setNotifications = useWorkspaceStore((s) => s.setNotifications);
  const queryClient = useQueryClient();

  // Ids we have already shown the user. A ref, not state: mutating it must not
  // trigger a re-render, and it has to survive across polls.
  const seen = useRef<Set<string>>(new Set());
  const primed = useRef(false);

  const authenticated = status === 'authenticated';

  const { data: items } = useNotifications(authenticated);

  useEffect(() => {
    if (!authenticated) {
      // Reset so a future different sign-in re-primes cleanly and never
      // leaves a previous user's rows in the drawer after logout.
      seen.current = new Set();
      primed.current = false;
      setNotifications([]);
      return;
    }

    const token = getToken();
    if (!token) return;

    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const connect = async () => {
      try {
        const res = await fetch(`${API_URL}/notifications/stream`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`SSE status ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!disposed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (frame.includes('event: notification')) {
              void queryClient.invalidateQueries({ queryKey: qk.notifications.all });
            }
          }
        }
      } catch {
        // Fall through to reconnect; 30s query polling still runs in parallel.
      }
      if (!disposed && !controller.signal.aborted) {
        reconnectTimer = setTimeout(() => void connect(), 5_000);
      }
    };

    void connect();
    return () => {
      disposed = true;
      controller.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [authenticated, queryClient, setNotifications]);

  useEffect(() => {
    if (!authenticated || !items) return;

    // Genuinely-new unread ids: not seen before AND currently unread.
    const fresh = items.filter((n) => !n.read && !seen.current.has(n.id));
    // Track every id we've now observed, read or not.
    for (const n of items) seen.current.add(n.id);

    setNotifications(items);

    // Sound only after the first load has primed the seen-set, and only if the
    // operator hasn't muted. Read the flag at ring-time so a mid-session mute
    // takes effect immediately.
    if (primed.current && fresh.length > 0) {
      // Two independent mutes, and both have to be off for a chime. The
      // workspace store's is the per-device one behind the top bar's speaker
      // button; the settings store's is the account preference that follows
      // the user between devices. Read at ring-time so a mid-session change to
      // either takes effect on the next notification, not the next reload.
      const deviceMuted = useWorkspaceStore.getState().notificationsMuted;
      const soundEnabled = useSettingsStore.getState().prefs.notifications.sound;
      if (!deviceMuted && soundEnabled) playNotificationSound();
    }
    primed.current = true;
  }, [authenticated, items, setNotifications]);

  return null;
}
