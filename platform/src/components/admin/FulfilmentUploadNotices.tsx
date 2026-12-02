/**
 * Notices from a bulk fulfilment upload (POST /api/admin/rewards/fulfilment/upload → `notices`).
 *
 * A notice is a row that WAS saved but that the owner must still see. The API returns them already
 * ordered by kind (previous-FY TDS first, then earlier-quarter TDS, then ONE grouped "dispatch recorded
 * on the Delivery date" line, then failed member notifications); this panel shows one group per kind with
 * its count. Failed rows never appear here (their details are in the row error). Shown on both fulfilment
 * screens (Gift Catalogue → Fulfilment and the Gifsy fulfilment console); renders nothing when empty.
 */
import { Info } from 'lucide-react'
import { UploadTruncationNote } from '@/components/admin/UploadTruncationNote'

/**
 * Most rows one fulfilment upload may carry — MIRRORS the API's FULFILMENT_MAX_ROWS
 * (api/src/rewards/rewards-fulfilment.helpers.ts), which refuses a bigger sheet with a 400. Change both together.
 */
export const FULFILMENT_MAX_ROWS = 500

export type FulfilmentNoticeKind =
  | 'PREVIOUS_FY_DELIVERY'
  | 'EARLIER_QUARTER_DELIVERY'
  | 'DISPATCH_FROM_DELIVERY_DATE'
  | 'NOTIFICATION_FAILED'

export interface FulfilmentUploadRowMessage {
  row: number
  orderNumber?: string
  message: string
}

export interface FulfilmentNotice {
  kind: FulfilmentNoticeKind
  /** null for a grouped notice that covers several rows (see `count`). */
  row: number | null
  orderNumber: string | null
  message: string
  count?: number
}

/** The upload result shape shared by both fulfilment screens. */
export interface FulfilmentUploadResult {
  processed: number
  succeeded: number
  skipped: number
  failed: number
  /** Capped at 500 rows (memory-safety 2026-11-13); `failed` is the true total. */
  errors: FulfilmentUploadRowMessage[]
  errorsTruncated?: boolean
  /** Saved rows the owner must still see (capped at 500; `noticeCount` = the true total). */
  notices?: FulfilmentNotice[]
  noticesTruncated?: boolean
  noticeCount?: number
  /** Rows per notice kind (true totals, not capped). */
  noticeCounts?: Partial<Record<FulfilmentNoticeKind, number>>
  /** DISTINCT saved rows with at least one notice (a row can carry several notes). */
  noticeRowCount?: number
}

/** Group headings, in display order. */
export const NOTICE_GROUP_TITLES: Record<FulfilmentNoticeKind, string> = {
  PREVIOUS_FY_DELIVERY: 'Delivery dated in an earlier financial year (194R TDS)',
  EARLIER_QUARTER_DELIVERY: 'Delivery dated in an earlier quarter of this financial year (194R TDS)',
  DISPATCH_FROM_DELIVERY_DATE: 'Dispatch recorded on the Delivery date',
  NOTIFICATION_FAILED: 'Member notification not sent',
}
const ORDER = Object.keys(NOTICE_GROUP_TITLES) as FulfilmentNoticeKind[]

export function FulfilmentUploadNotices({
  notices,
  truncated,
  total,
  counts,
  rowCount,
}: {
  notices: FulfilmentNotice[] | undefined
  truncated?: boolean
  total?: number
  counts?: Partial<Record<FulfilmentNoticeKind, number>>
  /** Distinct saved rows with notices (server `noticeRowCount`). */
  rowCount?: number
}) {
  if (!notices || notices.length === 0) return null
  const groups = ORDER.map((kind) => ({ kind, items: notices.filter((n) => n.kind === kind) })).filter((g) => g.items.length)
  // Notes = one per row per kind (a grouped line counts each of its rows); rows = DISTINCT rows.
  const notes = Object.values(counts ?? {}).reduce((a, b) => a + (b ?? 0), 0) || notices.length
  const rowsNoted = rowCount ?? notes
  return (
    <section className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 space-y-2" data-testid="fulfilment-notices" aria-labelledby="fulfilment-notices-title">
      <h3 id="fulfilment-notices-title" className="flex items-center gap-1.5 text-xs font-semibold text-blue-900">
        <Info className="w-3.5 h-3.5" aria-hidden="true" /> Saved — please note
      </h3>
      <p role="status" className="text-xs text-blue-800" data-testid="fulfilment-notices-summary">
        {rowsNoted} saved {rowsNoted === 1 ? 'row needs' : 'rows need'} a check
        {notes !== rowsNoted ? ` (${notes} ${notes === 1 ? 'note' : 'notes'})` : ''}.
      </p>
      <UploadTruncationNote
        shown={notices.length}
        total={total}
        truncated={truncated}
        noun="notices"
        next="Those rows were saved too."
        className="text-blue-800"
      />
      <div className="max-h-56 overflow-y-auto space-y-2">
        {groups.map((g) => (
          <div key={g.kind} data-testid={`fulfilment-notices-${g.kind}`}>
            <h4 className="text-xs font-semibold text-blue-900">
              {NOTICE_GROUP_TITLES[g.kind]} ({counts?.[g.kind] ?? g.items.length})
            </h4>
            <ul className="mt-0.5 space-y-0.5">
              {g.items.map((n, i) => (
                <li key={i} className="text-xs text-blue-800">
                  {n.row != null && (
                    <span className="font-mono font-semibold">
                      Row {n.row}
                      {n.orderNumber ? ` — ${n.orderNumber}` : ''}:{' '}
                    </span>
                  )}
                  {n.message}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  )
}
