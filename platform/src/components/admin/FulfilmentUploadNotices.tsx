/**
 * Notices from a bulk fulfilment upload (POST /api/admin/rewards/fulfilment/upload → `notices`).
 *
 * A notice is a row that WAS applied but that the owner must still see — e.g. a Delivery date in an
 * earlier financial year ("counts in FY 2025-26 for 194R TDS"), or a dispatch recorded on the Delivery
 * date because no Dispatch date was given. Shown next to the row errors on both fulfilment screens
 * (Gift Catalogue → Fulfilment and the Gifsy fulfilment console); renders nothing when there are none.
 */
import { Info } from 'lucide-react'
import { UploadTruncationNote } from '@/components/admin/UploadTruncationNote'

export interface FulfilmentUploadRowMessage {
  row: number
  orderNumber?: string
  message: string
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
  /** Applied rows the owner must still see (capped at 500; `noticeCount` = the true total). */
  notices?: FulfilmentUploadRowMessage[]
  noticesTruncated?: boolean
  noticeCount?: number
}

export function FulfilmentUploadNotices({
  notices,
  truncated,
  total,
}: {
  notices: FulfilmentUploadRowMessage[] | undefined
  truncated?: boolean
  total?: number
}) {
  if (!notices || notices.length === 0) return null
  return (
    <div className="space-y-1.5">
      <UploadTruncationNote
        shown={notices.length}
        total={total}
        truncated={truncated}
        noun="notices"
        next="Those rows were saved too."
      />
      <div
        className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 space-y-1 max-h-44 overflow-y-auto"
        data-testid="fulfilment-notices"
        role="status"
      >
        <p className="flex items-center gap-1.5 text-xs font-semibold text-blue-800 mb-2">
          <Info className="w-3.5 h-3.5" aria-hidden="true" /> Saved — please note
        </p>
        {notices.map((n, i) => (
          <p key={i} className="text-xs text-blue-800">
            <span className="font-mono font-semibold">
              Row {n.row}
              {n.orderNumber ? ` — ${n.orderNumber}` : ''}:{' '}
            </span>
            {n.message}
          </p>
        ))}
      </div>
    </div>
  )
}
