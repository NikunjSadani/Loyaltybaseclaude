'use client';

/** Small shared pieces of the Visibility campaigns screens (loading / error / clash list / status badge). */

import { AlertCircle, Loader2 } from 'lucide-react';
import { clashText, type CampaignClash, type CampaignStatus } from '@/lib/visibility-campaigns';
import { formatCampaignCount, formatCampaignIstDateTime } from '@/lib/visibility-campaigns-shared';

/** A loading placeholder that screen readers announce ("Loading outlets…"). */
export function LoadingBlock({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className="flex items-center justify-center gap-2 py-12">
      <Loader2 className="w-6 h-6 text-gray-300 animate-spin" aria-hidden />
      <span className="sr-only">{label}…</span>
    </div>
  );
}

export function ErrorBlock({ message, onRetry, retrying }: { message: string; onRetry?: () => void; retrying?: boolean }) {
  return (
    <div role="alert" className="py-8 text-center">
      <p className="text-sm text-red-600">{message}</p>
      {onRetry && (
        <button type="button" onClick={onRetry} disabled={retrying}
          className="mt-3 text-xs text-[var(--brand-primary)] hover:underline disabled:opacity-50">
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      )}
    </div>
  );
}

/** A refusal from the server, in its own words — plus the named clashes when the refusal was an overlap. */
export function RefusalNote({
  error, clashes, totalClashes, testId = 'campaign-refusal',
}: { error: string; clashes?: CampaignClash[]; totalClashes?: number; testId?: string }) {
  return (
    <div role="alert" data-testid={testId} className="bg-red-50 border border-red-200 rounded-lg px-3 py-2.5 space-y-1.5">
      <p className="text-xs text-red-700 flex items-start gap-1.5">
        <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden />{error}
      </p>
      {clashes && clashes.length > 0 && (
        <ul className="list-disc pl-8 space-y-0.5" data-testid="campaign-clash-list">
          {clashes.map((c) => (
            <li key={`${c.outletId}-${c.otherCampaignId}`} className="text-[11px] text-red-700">{clashText(c)}</li>
          ))}
        </ul>
      )}
      {clashes && typeof totalClashes === 'number' && totalClashes > clashes.length && (
        <p className="text-[11px] text-red-700 pl-5">…and {formatCampaignCount(totalClashes - clashes.length)} more.</p>
      )}
    </div>
  );
}

const STATUS_CLASS: Record<CampaignStatus, string> = {
  SCHEDULED: 'bg-blue-50 text-blue-700 border-blue-200',
  LIVE: 'bg-green-50 text-green-700 border-green-200',
  ENDED: 'bg-gray-100 text-gray-600 border-gray-200',
  ARCHIVED: 'bg-amber-50 text-amber-800 border-amber-200',
};

export function StatusBadge({ status, label }: { status: CampaignStatus; label: string }) {
  return (
    <span className={`inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full border ${STATUS_CLASS[status] ?? STATUS_CLASS.ENDED}`}>
      {label}
    </span>
  );
}

/** An instant as IST date + time — the one campaign-screen wording (visibility-campaigns-shared). */
export function formatWhen(iso: string): string {
  return formatCampaignIstDateTime(iso);
}

/** "1 outlet" / "1,234 outlets" (en-IN grouping). */
export function outletsText(n: number): string {
  return n === 1 ? '1 outlet' : `${formatCampaignCount(n)} outlets`;
}
