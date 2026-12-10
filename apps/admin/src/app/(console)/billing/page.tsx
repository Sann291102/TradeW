'use client';

import { useState } from 'react';
import { admin, type AdminBillingOrderRow, type AdminWebhookRow } from '@/lib/api';
import { Empty, Panel, Pill, SectionTitle, Table, Td, Th, fmtTime, usePolling } from '@/components/ui';

function fmtAmount(minor: number, currency: string): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: (currency || 'usd').toUpperCase(),
  }).format(minor / 100);
}

export default function AdminBillingPage() {
  const [statusFilter, setStatusFilter] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [sendEmail, setSendEmail] = useState(false);
  const [broadcastBusy, setBroadcastBusy] = useState(false);

  const orders = usePolling(
    () => admin.billing.orders({ status: statusFilter || undefined, limit: 50 }),
    [statusFilter],
    15_000,
  );
  const webhooks = usePolling(() => admin.billing.webhooks({ limit: 50 }), [], 15_000);

  async function issueRefund(order: AdminBillingOrderRow) {
    if (!window.confirm(`Refund remaining balance for order ${order.id.slice(0, 8)} (${order.user.email})?`)) return;
    setBusyId(order.id);
    setNotice(null);
    try {
      const res = await admin.billing.refund(order.id);
      setNotice(`Refund ${res.refundId} created (${res.status}).`);
      orders.refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Refund failed.');
    } finally {
      setBusyId(null);
    }
  }

  async function retryWebhook(eventId: string) {
    setBusyId(eventId);
    setNotice(null);
    try {
      const res = await admin.billing.retryWebhook(eventId);
      setNotice(`Webhook ${res.eventId} -> ${res.status}.`);
      webhooks.refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Retry failed.');
    } finally {
      setBusyId(null);
    }
  }

  async function sendBroadcast(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || !body.trim()) return;
    setBroadcastBusy(true);
    setNotice(null);
    try {
      const res = await admin.notifications.broadcast({ title: title.trim(), body: body.trim(), sendEmail });
      setNotice(`Broadcast delivered to ${res.created} account(s)${res.emailed ? `, ${res.emailed} emailed` : ''}.`);
      setTitle('');
      setBody('');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Broadcast failed.');
    } finally {
      setBroadcastBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-[1600px] space-y-5 p-5">
      <header>
        <h1 className="text-[20px] font-semibold tracking-tight">Billing &amp; Announcements</h1>
        <p className="text-[12px] text-muted">
          Stripe checkout orders, refunds, webhook recovery, and platform-wide announcement broadcasts.
        </p>
      </header>

      {notice && (
        <div className="rounded-md border border-teal/40 bg-teal/10 px-3 py-2 text-[12px] text-text">{notice}</div>
      )}

      <SectionTitle>Platform announcement broadcast</SectionTitle>
      <Panel title="Send notification to all active users">
        <form onSubmit={sendBroadcast} className="grid gap-3 md:grid-cols-[1fr_2fr_auto] md:items-end">
          <label className="block space-y-1 text-[11px] text-muted">
            <span>Title</span>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Scheduled maintenance window"
              className="w-full rounded-md border border-white/10 bg-black/40 px-2.5 py-1.5 text-[12px] text-text outline-none focus:border-teal"
              required
            />
          </label>
          <label className="block space-y-1 text-[11px] text-muted">
            <span>Message</span>
            <input
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Short announcement body shown in Notifications"
              className="w-full rounded-md border border-white/10 bg-black/40 px-2.5 py-1.5 text-[12px] text-text outline-none focus:border-teal"
              required
            />
          </label>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-[11.5px] text-muted">
              <input type="checkbox" checked={sendEmail} onChange={(e) => setSendEmail(e.target.checked)} className="accent-teal" />
              Also send email
            </label>
            <button
              type="submit"
              disabled={broadcastBusy}
              className="rounded-md bg-teal px-3 py-1.5 text-[12px] font-semibold text-black hover:opacity-90 disabled:opacity-50"
            >
              {broadcastBusy ? 'Sending…' : 'Broadcast'}
            </button>
          </div>
        </form>
      </Panel>

      <SectionTitle>Billing orders &amp; refunds</SectionTitle>
      <Panel
        title="Checkout & renewal orders"
        subtitle={`${orders.data?.orders.length ?? 0} loaded`}
        right={
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-md border border-white/10 bg-black/40 px-2 py-1 text-[11.5px] outline-none focus:border-teal"
          >
            <option value="">All statuses</option>
            <option value="paid">Paid</option>
            <option value="failed">Failed</option>
            <option value="pending">Pending</option>
            <option value="refunded">Refunded</option>
            <option value="partially_refunded">Partially refunded</option>
          </select>
        }
      >
        {orders.data && orders.data.orders.length > 0 ? (
          <Table
            head={
              <>
                <Th>Created</Th>
                <Th>User</Th>
                <Th>Item</Th>
                <Th>Kind</Th>
                <Th className="text-right">Total</Th>
                <Th>Status</Th>
                <Th>Actions</Th>
              </>
            }
          >
            {orders.data.orders.map((o: AdminBillingOrderRow) => {
              const refundable =
                o.stripePaymentIntentId && ['paid', 'partially_refunded'].includes(o.status) && o.totalMinor > o.refundedMinor;
              return (
                <tr key={o.id} className="transition-colors hover:bg-white/[0.03]">
                  <Td className="num text-muted">{fmtTime(o.createdAt)}</Td>
                  <Td className="max-w-[200px] truncate">{o.user.email}</Td>
                  <Td>{o.itemId}</Td>
                  <Td className="text-muted">{o.kind}</Td>
                  <Td className="num text-right">{fmtAmount(o.totalMinor, o.currency)}</Td>
                  <Td>
                    <Pill tone={o.status === 'paid' ? 'good' : o.status === 'failed' ? 'bad' : 'neutral'}>{o.status}</Pill>
                  </Td>
                  <Td>
                    {refundable ? (
                      <button
                        type="button"
                        disabled={busyId === o.id}
                        onClick={() => void issueRefund(o)}
                        className="rounded border border-white/15 px-2 py-0.5 text-[11px] hover:border-teal disabled:opacity-50"
                      >
                        {busyId === o.id ? 'Refunding…' : 'Refund'}
                      </button>
                    ) : (
                      <span className="text-faint">—</span>
                    )}
                  </Td>
                </tr>
              );
            })}
          </Table>
        ) : (
          <Empty>{orders.loading ? 'Loading…' : 'No billing orders found.'}</Empty>
        )}
      </Panel>

      <SectionTitle>Stripe webhooks</SectionTitle>
      <Panel title="Recent StripeWebhookEvent deliveries" subtitle={`${webhooks.data?.events.length ?? 0} loaded`}>
        {webhooks.data && webhooks.data.events.length > 0 ? (
          <Table
            head={
              <>
                <Th>Received</Th>
                <Th>Event ID</Th>
                <Th>Type</Th>
                <Th>Attempts</Th>
                <Th>Status</Th>
                <Th>Last error</Th>
                <Th>Action</Th>
              </>
            }
          >
            {webhooks.data.events.map((ev: AdminWebhookRow) => (
              <tr key={ev.id} className="transition-colors hover:bg-white/[0.03]">
                <Td className="num text-muted">{fmtTime(ev.receivedAt)}</Td>
                <Td className="font-mono text-[11px] text-muted">{ev.eventId}</Td>
                <Td>{ev.type}</Td>
                <Td className="num">{ev.attempts}</Td>
                <Td>
                  <Pill tone={ev.status === 'processed' ? 'good' : ev.status === 'failed' ? 'bad' : 'neutral'}>
                    {ev.status}
                  </Pill>
                </Td>
                <Td className="max-w-[260px] truncate text-muted">{ev.lastError ?? '—'}</Td>
                <Td>
                  {ev.status === 'failed' ? (
                    <button
                      type="button"
                      disabled={busyId === ev.eventId}
                      onClick={() => void retryWebhook(ev.eventId)}
                      className="rounded border border-white/15 px-2 py-0.5 text-[11px] hover:border-teal disabled:opacity-50"
                    >
                      {busyId === ev.eventId ? 'Retrying…' : 'Retry'}
                    </button>
                  ) : (
                    <span className="text-faint">—</span>
                  )}
                </Td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty>{webhooks.loading ? 'Loading…' : 'No webhook events recorded yet.'}</Empty>
        )}
      </Panel>
    </div>
  );
}
