/* ─── Gift dispatch / fulfilment — pure types + business logic ─────────────────
 *
 * Everything here is PURE (no fetch, no DOM, no localStorage) so the console's
 * status-transition guard, the fulfilment-payload builder, the list-filter query
 * builder, and the status timeline are all straightforwardly unit-testable. The
 * side-effectful adapters (fetch, xlsx download) live in the pages that call these.
 *
 * Contract mirrors platform/docs/plans/GIFT-CATALOGUE-AND-DISPATCH-DESIGN.md §5 / §2.
 * Endpoints consumed by the Gifsy fulfilment console (FE `/api/*` → backend `/v1/*`):
 *   GET   /api/admin/gift-orders                 (cross-tenant list + filter → { items })
 *   GET   /api/admin/gift-orders/:id             (detail → flat object)
 *   PATCH /api/admin/gift-orders/:id/fulfilment  (set channel / partner / tracking / refs)
 *   POST  /api/admin/gift-orders/:id/transition  (guarded edge-map, incl. Gifsy-only RETURNED)
 *   GET   /api/admin/rewards/fulfilment/template (xlsx blob — reused bulk sheet)
 *   POST  /api/admin/rewards/fulfilment/upload   (multipart "file" — reused bulk upload)
 * ─────────────────────────────────────────────────────────────────────────── */

import { formatISTDateTime } from './ist-date';
import { CASH_REDEMPTION_MODES } from './redemption-mode';
import {
  NEXT_STATUS,
  hasIssuedVoucher,
  nextStatusOptions,
  type TransitionableOrder,
} from './redemption-order-transitions';

// ─── Status + channel enums ───────────────────────────────────────────────────

export type GiftOrderStatus =
  | 'PENDING'
  | 'CONFIRMED'
  | 'PROCESSING'
  | 'DISPATCHED'
  | 'DELIVERED'
  | 'CANCELLED'
  | 'RETURNED'
  | 'FAILED'
  | 'REVERSED';

/** Fulfilment channels (design §10). DIGITAL_VOUCHER exposes no shipping PII. */
export type GiftFulfilmentChannel =
  | 'FULFILLED_BY_AMAZON'
  | 'GIFSY_WAREHOUSE'
  | 'BRAND'
  | 'DIGITAL_VOUCHER';

export const GIFT_ORDER_STATUS_LABEL: Record<string, string> = {
  PENDING: 'Pending',
  CONFIRMED: 'Confirmed',
  PROCESSING: 'Processing',
  DISPATCHED: 'Dispatched',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
  RETURNED: 'Returned',
  FAILED: 'Failed',
  REVERSED: 'Reversed',
};

/** Tailwind pill classes per status (mirrors the reward-catalogue fulfilment table). */
export const GIFT_ORDER_STATUS_BADGE: Record<string, string> = {
  PENDING: 'bg-amber-50 text-amber-700 border-amber-100',
  CONFIRMED: 'bg-blue-50 text-blue-700 border-blue-100',
  PROCESSING: 'bg-blue-50 text-blue-700 border-blue-100',
  DISPATCHED: 'bg-indigo-50 text-indigo-700 border-indigo-100',
  DELIVERED: 'bg-green-50 text-green-700 border-green-100',
  CANCELLED: 'bg-red-50 text-red-600 border-red-100',
  RETURNED: 'bg-orange-50 text-orange-700 border-orange-100',
  FAILED: 'bg-red-50 text-red-600 border-red-100',
  REVERSED: 'bg-gray-50 text-gray-500 border-gray-200',
};

export function statusLabel(status: string): string {
  return GIFT_ORDER_STATUS_LABEL[status] ?? status;
}

export function statusBadgeClass(status: string): string {
  return GIFT_ORDER_STATUS_BADGE[status] ?? GIFT_ORDER_STATUS_BADGE.REVERSED;
}

export const GIFT_FULFILMENT_CHANNELS: { value: GiftFulfilmentChannel; label: string }[] = [
  { value: 'FULFILLED_BY_AMAZON', label: 'Fulfilled by Amazon' },
  { value: 'GIFSY_WAREHOUSE', label: 'Gifsy warehouse' },
  { value: 'BRAND', label: 'Brand / supplier' },
  { value: 'DIGITAL_VOUCHER', label: 'Digital voucher' },
];

export function channelLabel(value?: string | null): string {
  if (!value) return '—';
  return GIFT_FULFILMENT_CHANNELS.find((c) => c.value === value)?.label ?? value;
}

/** A digital voucher ships no physical parcel — the fulfilment form asks for a code, not tracking. */
export function isVoucherChannel(channel?: string | null): boolean {
  return channel === 'DIGITAL_VOUCHER';
}

// ─── Status steps (Gifsy ops console — sees + acts on ALL tenants) ─────────────

/** No step leads out of this status, whatever the order type (Cancelled / Returned / Failed / Reversed). */
export function isTerminalStatus(status?: string | null): boolean {
  return (NEXT_STATUS[status ?? ''] ?? []).length === 0;
}

/**
 * The steps the order page offers, and why some or all are missing. The rules are the shared
 * `nextStatusOptions` (status map + cash / issued voucher / Hubble), which mirrors the server's
 * `manualTransitionRefusal`. One more server rule applies here because this page's confirm box takes no voucher
 * code: a digital voucher cannot be marked Delivered before its code is saved (`digitalVoucherDeliveryRefusal`).
 */
export function giftOrderSteps(
  order: TransitionableOrder & {
    fulfilmentChannel?: string | null;
    hubbleCodeLocked?: boolean;
    voucherCancelUnlocksRefund?: boolean;
  },
): { steps: string[]; note: string | null } {
  const issued = hasIssuedVoucher(order.voucherCode) || order.voucherIssued === true;
  const allowed = nextStatusOptions(order);
  const needsCode = allowed.includes('DELIVERED') && isVoucherChannel(order.fulfilmentChannel) && !issued;
  const steps = needsCode ? allowed.filter((s) => s !== 'DELIVERED') : allowed;
  if (needsCode) {
    if (!order.hubbleCodeLocked) {
      return { steps, note: 'To mark this order Delivered, first save its voucher code in Fulfilment details above.' };
    }
    return {
      steps,
      // "Fulfil manually" is offered there only while the Hubble flag is open.
      note: order.hubbleNeedsReconcile
        ? 'This order is marked for Hubble, so its voucher code cannot be saved on this page. To mark it Delivered, a ' +
          'Gifsy admin must first add the code with "Fulfil manually" in Gift Catalogue → Fulfilment.'
        : 'This order is marked for Hubble, so its voucher code cannot be saved by hand and it cannot be marked Delivered. ' +
          'Ask the Gifsy tech team to check it.',
    };
  }
  if (steps.length > 0 || isTerminalStatus(order.status)) return { steps, note: null };

  if (CASH_REDEMPTION_MODES.has(order.redemptionMode ?? '')) {
    return {
      steps,
      note: 'This is a cash redemption. It is settled through the bank payout, so its status cannot be changed here.',
    };
  }
  if (order.hubbleForwardBlocked && (order.status === 'CONFIRMED' || order.status === 'PROCESSING')) {
    return {
      steps,
      note:
        'This voucher is with Hubble and no code has come back yet, so the order cannot be moved or refunded by hand. ' +
        'A Gifsy admin can use "Retry with Hubble" or "Fulfil manually" in Gift Catalogue → Fulfilment.',
    };
  }
  if (order.hubbleForwardBlocked && order.status === 'DISPATCHED' && order.hubbleNeedsReconcile) {
    return {
      steps,
      note:
        'This voucher is with Hubble and no code has come back yet, so the order cannot be moved or refunded by hand. ' +
        'A Gifsy admin can add the code with "Fulfil manually" in Gift Catalogue → Fulfilment.',
    };
  }
  // Before the Hubble refund block: after a failed Hubble order, cancelling the manual code lifts that block too.
  if (order.voucherCancelUnlocksRefund ?? (issued && !order.hubbleRefundBlocked)) {
    return {
      steps,
      note:
        'A voucher code was issued for this order, so its points cannot be refunded yet. A Gifsy admin must first record ' +
        '"Voucher cancelled with vendor" in Gift Catalogue → Fulfilment.',
    };
  }
  if (order.hubbleRefundBlocked || issued) {
    return {
      steps,
      note: 'This order was sent to Hubble, so a voucher may already exist. It cannot be cancelled or returned by hand.',
    };
  }
  return { steps, note: 'No status change is available for this order right now.' };
}

/**
 * Wallet-/value-touching transitions. RETURNED reverses a delivered order's value
 * (194R + disbursal), CANCELLED / FAILED refund the member's points. These get a
 * stronger, explicit confirmation than a routine forward step.
 */
export function isWalletTouching(to: string): boolean {
  return to === 'RETURNED' || to === 'CANCELLED' || to === 'FAILED' || to === 'REVERSED';
}

/** A DELIVERED→RETURNED step is the Gifsy-only value-reversal edge. */
export function isReversal(from: string, to: string): boolean {
  return from === 'DELIVERED' && to === 'RETURNED';
}

export interface ConfirmCopy {
  title: string;
  description: string;
  danger: boolean;
  confirmLabel: string;
}

/**
 * Confirmation copy for a status change. Every status change confirms (task: "Confirm
 * on status changes"); the wallet-/value-touching ones carry an honest, specific
 * warning about the irreversible money/tax effect rather than a generic "are you sure".
 */
export function confirmCopyFor(from: string, to: string): ConfirmCopy {
  const toLabel = statusLabel(to);
  if (isReversal(from, to)) {
    return {
      title: 'Reverse this delivered order?',
      description:
        'Marking a DELIVERED order as Returned reverses its value — it zeroes the order value used by 194R and the gift-disbursal report, and refunds all the points taken for it to the member\'s wallet. This cannot be undone from here.',
      danger: true,
      confirmLabel: 'Confirm return',
    };
  }
  if (to === 'RETURNED') {
    // Not yet delivered (CONFIRMED / DISPATCHED): the server refunds and zeroes the value just the same,
    // and sends the member no message (only Dispatched / Delivered / Cancelled do).
    return {
      title: 'Mark this order returned?',
      description:
        "Marking the order Returned refunds all the points taken for it to the member's wallet and sets the order value to zero. The member is not sent a message. This cannot be undone.",
      danger: true,
      confirmLabel: 'Confirm return',
    };
  }
  if (to === 'CANCELLED') {
    return {
      title: 'Cancel this order?',
      description:
        from === 'PENDING'
          ? 'The member has not confirmed this order, so no points were taken and none are refunded. This cannot be undone.'
          : "Cancelling refunds the member's points to their wallet. This cannot be undone.",
      danger: true,
      confirmLabel: 'Cancel order',
    };
  }
  if (to === 'FAILED') {
    return {
      title: 'Mark this order failed?',
      description:
        "Marking the order Failed refunds all the points taken for it to the member's wallet. The member is not sent a message. This cannot be undone.",
      danger: true,
      confirmLabel: 'Mark failed',
    };
  }
  return {
    title: `Advance order to ${toLabel}?`,
    description: `This moves the order to ${toLabel} and notifies the member where applicable.`,
    danger: false,
    confirmLabel: `Confirm → ${toLabel}`,
  };
}

// ─── List filters → query string ──────────────────────────────────────────────

export interface GiftOrderFilters {
  /** Tenant clientId; '' / undefined = all tenants. */
  clientId?: string;
  status?: string;
  channel?: string;
  /** Free-text order-number search. */
  q?: string;
  /** ISO date (yyyy-mm-dd) inclusive lower / upper bound on createdAt. */
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

export function emptyGiftOrderFilters(): GiftOrderFilters {
  return { clientId: '', status: 'all', channel: 'all', q: '', from: '', to: '' };
}

/** True when no filter narrows the list (everything at defaults). */
export function isFiltersEmpty(f: GiftOrderFilters): boolean {
  return (
    !f.clientId &&
    (!f.status || f.status === 'all') &&
    (!f.channel || f.channel === 'all') &&
    !f.q?.trim() &&
    !f.from &&
    !f.to
  );
}

/**
 * Build the `GET /api/admin/gift-orders` query string from the filter state. Only
 * active constraints are emitted; the 'all' sentinel for status/channel is dropped.
 * Returns a leading '?' when any param is present, else ''.
 */
export function buildListQuery(f: GiftOrderFilters): string {
  const params = new URLSearchParams();
  if (f.clientId) params.set('clientId', f.clientId);
  if (f.status && f.status !== 'all') params.set('status', f.status);
  if (f.channel && f.channel !== 'all') params.set('channel', f.channel);
  if (f.q && f.q.trim()) params.set('q', f.q.trim());
  if (f.from) params.set('from', f.from);
  if (f.to) params.set('to', f.to);
  params.set('page', String(f.page ?? 1));
  params.set('limit', String(f.limit ?? 100));
  const s = params.toString();
  return s ? `?${s}` : '';
}

// ─── Fulfilment payload builder ────────────────────────────────────────────────

export interface FulfilmentDraft {
  fulfilmentChannel: string;
  logisticsPartner: string;
  trackingNumber: string;
  trackingUrl: string;
  supplierOrderRef: string;
  voucherCode: string;
  /** Optional card PIN (card number + PIN gift cards). */
  voucherPin: string;
  voucherProvider: string;
}

/**
 * The mask character the API uses for a hidden voucher code / PIN ("••••1234", "••••") — shown to a
 * Gifsy staff who manages orders without the reserved `rewards:view_voucher_code`. No real code or
 * PIN contains it, so a value carrying it is a MASK and must never be put in a write (the server
 * refuses it too — voucher-write-guard VOUCHER_MASKED_VALUE_MESSAGE).
 */
export const VOUCHER_MASK_CHAR = '•';
export function isMaskedVoucherValue(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.includes(VOUCHER_MASK_CHAR);
}
/** A stored value usable as draft content — a masked one is not (it would be written back). */
const unmasked = (v: string | null | undefined) => (isMaskedVoucherValue(v) ? '' : v ?? '');

export function emptyFulfilmentDraft(order?: Partial<GiftOrderDetail>): FulfilmentDraft {
  return {
    fulfilmentChannel: order?.fulfilmentChannel ?? '',
    logisticsPartner: order?.logisticsPartner ?? '',
    trackingNumber: order?.trackingNumber ?? '',
    trackingUrl: order?.trackingUrl ?? '',
    supplierOrderRef: order?.supplierOrderRef ?? '',
    // A MASKED stored code / PIN is never seeded into the draft (it is display-only).
    voucherCode: unmasked(order?.voucherCode),
    voucherPin: unmasked(order?.voucherPin),
    voucherProvider: order?.voucherProvider ?? '',
  };
}

export interface FulfilmentValidation {
  ok: boolean;
  error?: string;
}

/** What is already STORED on the order (the server's truth — not the editable draft). */
export interface StoredVoucher {
  voucherCode?: string | null;
  voucherPin?: string | null;
  voucherProvider?: string | null;
}

const hasText = (v: string | null | undefined) => typeof v === 'string' && v.trim() !== '';

/**
 * A fulfilment update needs at minimum a channel. A physical channel should carry a
 * tracking number OR a supplier order ref; a digital voucher should carry a code. We
 * WARN (not hard-block beyond the channel) so an operator can save a channel first
 * and add tracking later — the backend remains the source of truth.
 * `stored` = the order as saved: a STORED code counts as "card number present" for the PIN rule.
 * Any channel may be chosen with a stored code (a physical gift card carries a card no. / PIN too).
 */
export function validateFulfilment(
  d: FulfilmentDraft,
  stored: StoredVoucher = {},
): FulfilmentValidation {
  if (!d.fulfilmentChannel) return { ok: false, error: 'Pick a fulfilment channel.' };
  // Mirrors the backend (voucher-write-guard): a PIN needs its card number (typed or stored).
  if (d.voucherPin.trim() && !d.voucherCode.trim() && !hasText(stored.voucherCode)) {
    return { ok: false, error: 'Enter the card number before the PIN' };
  }
  return { ok: true };
}

/**
 * When the channel toggles between a physical channel and DIGITAL_VOUCHER, the
 * non-applicable fields must be cleared so we never persist (and show the member) a
 * stale tracking number under a new voucher code, or vice-versa. Pure so the toggle
 * handler + a unit test can share it.
 * Back on DIGITAL_VOUCHER, the STORED (locked) voucher values are restored from `stored` — a
 * channel round-trip never blanks a locked code / provider / PIN.
 */
export function resetNonApplicableFields(d: FulfilmentDraft, stored: StoredVoucher = {}): FulfilmentDraft {
  if (isVoucherChannel(d.fulfilmentChannel)) {
    // Digital voucher ships no parcel — drop all shipping fields; restore the stored voucher values.
    return {
      ...d,
      logisticsPartner: '', trackingNumber: '', trackingUrl: '', supplierOrderRef: '',
      // (A MASKED stored code / PIN is display-only — never restored into the draft.)
      ...(hasText(stored.voucherCode) && !isMaskedVoucherValue(stored.voucherCode) ? { voucherCode: stored.voucherCode!.trim() } : {}),
      ...(hasText(stored.voucherProvider) ? { voucherProvider: stored.voucherProvider!.trim() } : {}),
      ...(hasText(stored.voucherPin) && !isMaskedVoucherValue(stored.voucherPin) ? { voucherPin: stored.voucherPin!.trim() } : {}),
    };
  }
  // A physical channel carries no voucher — drop voucher fields.
  return { ...d, voucherCode: '', voucherPin: '', voucherProvider: '' };
}

/**
 * Build the PATCH /fulfilment body. We send the full editable SHIPPING field set every time —
 * a shipping field the operator blanked is sent as `null` so the backend clears it (a stale
 * tracking number must be correctable, not silently retained). `null` (not `''`) is
 * used so it passes the backend's `@IsOptional() @IsUrl()` on trackingUrl and clears
 * the nullable column; empty strings would trip URL validation. The channel is always
 * present (validation requires it).
 *
 * VOUCHER fields are different: a stored voucher code / provider can NEVER be cleared by this
 * write (only "Voucher cancelled with vendor" does) — the backend rejects a null / blank one
 * (DTO `@ValidateIf(v !== undefined) @IsString` + voucher-write-guard VOUCHER_BLANK), which used to
 * 400 every save of a physical order. So a blank voucherCode / voucherProvider / voucherPin is
 * OMITTED (= "no change"), never sent as null.
 *
 * Given `stored` (the order as saved), a voucher value EQUAL to the stored one is omitted too (it is
 * no change — the server treats it as a no-op anyway), and a stored value that is a MASK ("••••1234",
 * shown to staff without `rewards:view_voucher_code`) is never sent: a masked value must never be
 * written back over the real code / PIN.
 */
export function buildFulfilmentPayload(d: FulfilmentDraft, stored: StoredVoucher = {}): Record<string, unknown> {
  const orNull = (s: string) => {
    const t = s.trim();
    return t === '' ? null : t;
  };
  /** The trimmed draft value to send, or null = omit (blank, unchanged from stored, or the stored mask). */
  const voucherValue = (draft: string, saved: string | null | undefined): string | null => {
    const t = draft.trim();
    if (!t) return null;
    const s = typeof saved === 'string' ? saved.trim() : '';
    if (s && t === s) return null; // unchanged — includes an unchanged masked value
    return t;
  };
  const code = voucherValue(d.voucherCode, stored.voucherCode);
  const provider = voucherValue(d.voucherProvider, stored.voucherProvider);
  const pin = voucherValue(d.voucherPin, stored.voucherPin);
  return {
    fulfilmentChannel: d.fulfilmentChannel || null,
    logisticsPartner: orNull(d.logisticsPartner),
    trackingNumber: orNull(d.trackingNumber),
    trackingUrl: orNull(d.trackingUrl),
    supplierOrderRef: orNull(d.supplierOrderRef),
    // Voucher fields: sent only when entered and changed (never a null "clear" — see above). The PIN
    // needs a voucher code alongside (or one already stored on the order).
    ...(code ? { voucherCode: code } : {}),
    ...(provider ? { voucherProvider: provider } : {}),
    ...(pin ? { voucherPin: pin } : {}),
  };
}

// ─── Order shapes ──────────────────────────────────────────────────────────────

export interface GiftOrderSummary {
  id: string;
  orderNumber?: string | null;
  /** Owning tenant — for the cross-tenant console list + tenant filter. */
  clientId?: string | null;
  tenantName?: string | null;
  status: string;
  redemptionMode?: string | null;
  fulfilmentChannel?: string | null;
  rewardName?: string | null;
  partnerName?: string | null;
  totalPointsCost?: number | null;
  valuePaise?: number | null;
  trackingNumber?: string | null;
  /**
   * Internal "fulfilled by" vendor id. The BE already scopes the vendor list to this
   * vendor, so it is usually omitted; when present the vendor Orders page uses it as a
   * cheap defence-in-depth guard (drop a row that isn't this vendor's) against an API slip.
   */
  fulfilledByVendorId?: string | null;
  createdAt: string;
  updatedAt?: string | null;
  /** Delivered physical gift with no proof of delivery (server flag — never blocks anything). */
  noPod?: boolean;
}

export interface StatusHistoryEntry {
  status: string;
  /** When the step HAPPENED (a back-dated fulfilment-sheet date when one was given). */
  at: string;
  /** When a BACK-DATED step was actually entered; null/absent for a normal (same-time) row. */
  recordedAt?: string | null;
  /** Where a back-dated date came from, in plain words (e.g. "date taken from the Delivery date in the fulfilment sheet"). */
  dateOrigin?: string | null;
  note?: string | null;
  byName?: string | null;
}

export interface GiftOrderDetail extends GiftOrderSummary {
  trackingUrl?: string | null;
  supplierOrderRef?: string | null;
  voucherCode?: string | null;
  /** Card PIN (card number + PIN gift cards) — fulfilling operators / the fulfilling vendor only. */
  voucherPin?: string | null;
  /**
   * Server: the full code is NOT shown to this viewer. With a non-null voucherCode it is the MASKED
   * code ("••••1234" / "••••") a Gifsy staff without `rewards:view_voucher_code` sees — display only,
   * never written back; the PIN is then "••••" when one is stored.
   */
  voucherCodeMasked?: boolean;
  /** Server: a code is stored (sent when the viewer does not receive the full code). */
  voucherIssued?: boolean;
  /** Server: Hubble blocks forward / refund steps on this order (see TransitionableOrder). */
  hubbleForwardBlocked?: boolean;
  hubbleRefundBlocked?: boolean;
  /** Server: which way out to name when a step is missing (hubbleTransitionFlags in voucher-write-guard.ts). */
  hubbleCodeLocked?: boolean;
  hubbleNeedsReconcile?: boolean;
  voucherCancelUnlocksRefund?: boolean;
  voucherProvider?: string | null;
  /**
   * Server-computed: a set-once PIN / provider may still be added to the STORED code (paid, on an
   * addable status, not Hubble, not cash). The "Add the PIN…" box is offered only when true.
   */
  voucherFillable?: boolean;
  logisticsPartner?: string | null;
  /** Internal "fulfilled by" — ops/tenant only, never shown on the member tile. */
  fulfilledByVendorId?: string | null;
  fulfilledByVendorName?: string | null;
  /** Shipping PII (physical channels only) — ops-visible for support/disputes. */
  delivery?: {
    name?: string | null;
    address?: string | null;
    phone?: string | null;
  } | null;
  statusHistory?: StatusHistoryEntry[] | null;
  confirmedAt?: string | null;
  processedAt?: string | null;
  dispatchedAt?: string | null;
  deliveredAt?: string | null;
  cancelledAt?: string | null;
  returnedAt?: string | null;
}

export interface TimelineStep {
  status: string;
  date: string;
  note?: string;
}

/**
 * Build a status timeline for the detail view. Prefers the backend `statusHistory`
 * (authoritative, ordered, with actor + note); falls back to the stamped timestamps
 * when history is absent so the timeline is never empty for a progressed order.
 */
export function buildTimeline(o: GiftOrderDetail): TimelineStep[] {
  if (o.statusHistory && o.statusHistory.length > 0) {
    return o.statusHistory
      .slice()
      .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())
      .map((h) => ({
        status: statusLabel(h.status),
        date: h.at,
        note:
          [
            h.note,
            h.byName ? `by ${h.byName}` : null,
            h.recordedAt
              ? `${h.dateOrigin ?? 'date from the fulfilment sheet'}, entered ${formatISTDateTime(h.recordedAt)}`
              : null,
          ]
            .filter(Boolean)
            .join(' · ') || undefined,
      }));
  }
  const steps: TimelineStep[] = [{ status: 'Order placed', date: o.createdAt }];
  if (o.confirmedAt) steps.push({ status: 'Confirmed', date: o.confirmedAt });
  if (o.processedAt) steps.push({ status: 'Processing', date: o.processedAt });
  if (o.dispatchedAt) {
    steps.push({
      status: 'Dispatched',
      date: o.dispatchedAt,
      note: o.trackingNumber ? `Tracking: ${o.trackingNumber}` : undefined,
    });
  }
  if (o.deliveredAt) steps.push({ status: 'Delivered', date: o.deliveredAt });
  if (o.returnedAt) steps.push({ status: 'Returned', date: o.returnedAt });
  if (o.cancelledAt) steps.push({ status: 'Cancelled', date: o.cancelledAt });
  if (steps.length === 1 && o.status !== 'PENDING') {
    steps.push({ status: statusLabel(o.status), date: o.updatedAt ?? o.createdAt });
  }
  return steps;
}

// ─── Formatting helpers ────────────────────────────────────────────────────────

export function fmtValuePaise(p?: number | null): string {
  if (p == null) return '—';
  return `₹${(p / 100).toLocaleString('en-IN')}`;
}

export function fmtPoints(n?: number | null): string {
  if (n == null) return '—';
  return n.toLocaleString('en-IN');
}
