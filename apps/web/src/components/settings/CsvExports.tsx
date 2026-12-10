'use client';

import { useState } from 'react';
import { buttonClasses, cn } from '@tradew/ui';
import { fetchHoldings, fetchOrders, fetchPositions, fetchTrades } from '@/lib/oms';
import { downloadFile, toCsv, todayStamp } from '@/lib/settings/export';

/**
 * The four CSV exports, rescued from the Reports page.
 *
 * `/reports` was removed on 2026-12-10 (the owner wanted the page gone), and
 * this was the only part of it that did anything: four downloads built in the
 * browser from the same authenticated endpoints the Portfolio workspace
 * reads. Every row in a downloaded file is a row the API returned for this
 * account; nothing is synthesised. The rest of that page — a list of the
 * reporting features TradeW does NOT have — went with the page, because a
 * list of absent features is only worth a screen when it has a screen.
 *
 * It lives in Settings → Privacy → Export your data, beside the JSON account
 * export, which is where both links to Reports already pointed people. The
 * logic below is the old `ReportsClient`'s, unchanged: the same columns, the
 * same filenames, and the same refusal to download an empty file and call it
 * a report.
 */

type ExportId = 'orders' | 'trades' | 'positions' | 'holdings';

const EXPORTS: Array<{
  id: ExportId;
  label: string;
  hint: string;
  columns: string[];
  load: () => Promise<Array<Record<string, unknown>>>;
}> = [
  {
    id: 'orders',
    label: 'Order book',
    hint: 'Every order on your paper account: status, product, quantity, price, reject reason.',
    columns: [
      'placedAt', 'symbol', 'side', 'type', 'productType', 'validity', 'status',
      'quantity', 'filledQuantity', 'price', 'triggerPrice', 'avgFillPrice', 'charges', 'rejectReason',
    ],
    load: async () =>
      (await fetchOrders()).map((o) => ({ ...o, symbol: o.symbol ?? o.instrument?.symbol ?? o.instrumentId })),
  },
  {
    id: 'trades',
    label: 'Executed fills',
    hint: 'Each fill, with charges and the realised P&L it produced.',
    columns: ['executedAt', 'symbol', 'side', 'quantity', 'fillPrice', 'charges', 'realizedPnl', 'orderId'],
    load: async () =>
      (await fetchTrades()).map((t) => ({ ...t, symbol: t.instrument?.symbol ?? t.instrumentId })),
  },
  {
    id: 'positions',
    label: 'Open positions',
    hint: 'Current positions with average price, mark and unrealised P&L.',
    columns: [
      'symbol', 'productType', 'quantity', 'avgPrice', 'currentPrice',
      'unrealizedPnl', 'realizedPnl', 'dailyPnl', 'positionValue', 'marginUsed', 'positionStatus',
    ],
    load: async () => fetchPositions() as Promise<unknown[]> as Promise<Array<Record<string, unknown>>>,
  },
  {
    id: 'holdings',
    label: 'Holdings',
    hint: 'Settled holdings with cost, value and overall P&L.',
    columns: ['symbol', 'quantity', 'avgCost', 'ltp', 'investedValue', 'currentValue', 'overallPnl', 'overallPnlPct'],
    load: async () => fetchHoldings() as Promise<unknown[]> as Promise<Array<Record<string, unknown>>>,
  },
];

export function CsvExports() {
  const [busy, setBusy] = useState<ExportId | null>(null);
  const [result, setResult] = useState<{ id: ExportId; ok: boolean; text: string } | null>(null);

  async function run(entry: (typeof EXPORTS)[number]) {
    setBusy(entry.id);
    setResult(null);
    try {
      const rows = await entry.load();
      if (rows.length === 0) {
        // Not an error, and NOT a downloaded empty file pretending to be a
        // report: say there is nothing to export and stop.
        setResult({ id: entry.id, ok: false, text: 'Nothing to export — this list is empty on your account.' });
        return;
      }
      downloadFile(
        `tradew-${entry.id}-${todayStamp()}.csv`,
        toCsv(rows, entry.columns),
        'text/csv;charset=utf-8',
      );
      setResult({ id: entry.id, ok: true, text: `Exported ${rows.length} row${rows.length === 1 ? '' : 's'}.` });
    } catch (err) {
      setResult({ id: entry.id, ok: false, text: err instanceof Error ? err.message : 'Export failed.' });
    } finally {
      setBusy(null);
    }
  }

  return (
    <ul className="grid gap-2 sm:grid-cols-2">
      {EXPORTS.map((entry) => (
        <li key={entry.id} className="rounded-lg border border-border p-3">
          <div className="text-xs font-bold text-text">{entry.label}</div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{entry.hint}</p>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void run(entry)}
            className={cn('mt-2', buttonClasses({ variant: 'outline', size: 'sm' }))}
          >
            {busy === entry.id ? 'Exporting…' : 'Download CSV'}
          </button>
          {result?.id === entry.id && (
            <p className={cn('mt-1.5 text-[11px] font-medium', result.ok ? 'text-up' : 'text-amber')}>
              {result.text}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}
