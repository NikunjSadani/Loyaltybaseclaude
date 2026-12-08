'use client';

import { Ticket } from 'lucide-react';
import type { FulfilmentDraft } from '@/lib/gift-orders';
import { MaskedPin } from './masked-pin';

/**
 * The voucher half of the operator / vendor fulfilment form (admin/gift-orders/[id] and
 * vendor/orders/[id]) — ONE implementation of the lock rules the backend enforces:
 *  - once a code is STORED it is shown read-only (only "Voucher cancelled with vendor" clears it);
 *    the locked value is always read from the STORED order, never the draft (a channel round-trip
 *    can't blank it);
 *  - a stored PIN is read-only and masked behind "Show";
 *  - the set-once "Add the PIN for this card" box appears ONLY when the server would accept it —
 *    `fillable` (server-computed `voucherFillable`: paid, CONFIRMED…DELIVERED, not Hubble, not
 *    cash). Otherwise there is no PIN box for a stored code;
 *  - with no stored code, the code + optional PIN are entered together (the backend checks status);
 *  - `readOnly` (a PHYSICAL channel holding a stored code): only the stored card no. / PIN are
 *    shown, read-only — the code is never hidden whatever the channel; no input boxes.
 *  - `codeMasked` (a Gifsy staff without `rewards:view_voucher_code`): the stored code arrives MASKED
 *    ("••••1234") — shown as such with a hint, the PIN as "Saved (hidden)", never a "Show" toggle;
 *    display only (the draft never carries it — emptyFulfilmentDraft / buildFulfilmentPayload).
 * Labels: "Card no. / code" and "PIN (if the card has one)".
 */
export const MASKED_CODE_HINT = "Full code hidden — needs the 'View full voucher codes' permission";

/** "•••• 1234" — the masked tail spaced off the dots so it reads as the last 4, not part of a code. */
export function formatMaskedCode(code: string): string {
  return code.replace(/^(•+)(?=[^•])/, '$1 ');
}

/**
 * A MASKED voucher code for display: the dots are aria-hidden and screen readers hear
 * "Voucher code ending in 1234 (full code hidden)" (or "Voucher code (full code hidden)" for a fully
 * masked short code). Display only — never put this value in a form field.
 */
export function MaskedVoucherCode({
  code,
  className,
  testId,
  title,
}: {
  code: string;
  className?: string;
  testId?: string;
  /** Tooltip (e.g. MASKED_CODE_HINT) — on the Fulfilment queue the hint is a tooltip + one note above the table. */
  title?: string;
}) {
  const tail = code.replace(/^•+/, '').trim();
  return (
    <span className={className} data-testid={testId} title={title}>
      <span aria-hidden="true">{formatMaskedCode(code)}</span>
      <span className="sr-only">
        {tail ? `Voucher code ending in ${tail} (full code hidden)` : 'Voucher code (full code hidden)'}
      </span>
    </span>
  );
}

export function VoucherFulfilmentFields({
  storedCode,
  storedPin,
  codeMasked = false,
  orderNumber,
  fillable = false,
  readOnly = false,
  draft,
  set,
  inputCls,
}: {
  storedCode?: string | null;
  storedPin?: string | null;
  /** Server `voucherCodeMasked`: storedCode / storedPin are masks, not the real values. */
  codeMasked?: boolean;
  /** Names the PIN "Show" toggle for screen readers. */
  orderNumber?: string | null;
  /** Server: a set-once PIN may still be added to the stored code (GiftOrderDetail.voucherFillable). */
  fillable?: boolean;
  /** Show only the stored values (no code / PIN inputs) — used on a physical channel. */
  readOnly?: boolean;
  draft: FulfilmentDraft;
  set: <K extends keyof FulfilmentDraft>(k: K, v: FulfilmentDraft[K]) => void;
  inputCls: string;
}) {
  const code = storedCode?.trim() ? storedCode.trim() : null;
  const pin = storedPin?.trim() ? storedPin.trim() : null;
  // No PIN box for a stored code the server would not take a PIN on.
  const pinBox = !readOnly && !pin && (!code || fillable);
  if (readOnly && !code) return null;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <div className="space-y-1 sm:col-span-2">
        {code ? (
          <>
            <span className="text-xs font-medium text-gray-700 flex items-center gap-1.5">
              <Ticket className="w-3.5 h-3.5 text-amber-500" /> Card no. / code
            </span>
            <p className="text-sm font-mono text-gray-900 px-3 py-2 break-all" data-testid="ff-voucher-code-readonly">
              {codeMasked ? <MaskedVoucherCode code={code} /> : code}
            </p>
            {codeMasked && (
              <p className="px-3 text-[11px] text-gray-500" data-testid="ff-voucher-code-masked-hint">{MASKED_CODE_HINT}</p>
            )}
          </>
        ) : (
          <>
            <label className="text-xs font-medium text-gray-700 flex items-center gap-1.5" htmlFor="ff-voucher-code">
              <Ticket className="w-3.5 h-3.5 text-amber-500" /> Card no. / code
            </label>
            <input
              id="ff-voucher-code"
              value={draft.voucherCode}
              onChange={(e) => set('voucherCode', e.target.value)}
              placeholder="AMZ-XXXX-XXXX"
              data-testid="ff-voucher-code"
              className={inputCls}
            />
          </>
        )}
      </div>
      <div className="space-y-1">
        {pin ? (
          <>
            <span className="text-xs font-medium text-gray-700">PIN (if the card has one)</span>
            <p className="text-sm text-gray-900 px-3 py-2">
              {codeMasked ? (
                // The server sends only "••••" — no Show toggle (there is nothing to reveal).
                <span className="text-gray-600" data-testid="ff-voucher-pin-readonly">Saved (hidden)</span>
              ) : (
                <MaskedPin pin={pin} orderNumber={orderNumber} testId="ff-voucher-pin-readonly" />
              )}
            </p>
          </>
        ) : pinBox ? (
          <>
            <label className="text-xs font-medium text-gray-700" htmlFor="ff-voucher-pin">
              PIN (if the card has one)
            </label>
            <input
              id="ff-voucher-pin"
              value={draft.voucherPin}
              onChange={(e) => set('voucherPin', e.target.value)}
              maxLength={64}
              autoComplete="off"
              aria-describedby={code ? 'ff-voucher-pin-hint' : undefined}
              data-testid="ff-voucher-pin"
              className={inputCls}
            />
            {code && (
              <p id="ff-voucher-pin-hint" className="text-[11px] text-gray-500">
                Add the PIN for this card — it can be saved once
              </p>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
