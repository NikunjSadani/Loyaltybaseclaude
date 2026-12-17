'use client';

/**
 * Gifsy admin — "Edit" / "Delete" an UNPAID redemption from the Transactions list (owner-approved 2026-12-15).
 * Rendered by the page ONLY for GIFSY_ADMIN (me.role); the server re-checks the role, the tenant and the lock.
 *
 * Opening either action first reads GET …/manage and then shows, in this order:
 *   - deleted already  → "This redemption was deleted by Gifsy: <reason>" (nothing else);
 *   - locked           → the server's lockedMessage (a card is in a payment file) and a Close button — no form;
 *   - Delete           → the server's deletePreview.text, a required reason (5–500), red "Delete redemption";
 *   - Edit             → outlet mobile, a move to another outlet (pick from the list / type an ID / a new outlet with no ID
 *                        when the beats + ISR mapping is on), a required reason; a link to the UPI correction on
 *                        Payments. Cases cannot be edited. Only the fields that changed are sent.
 * One `requestId` per opened dialog, reused on every retry (a lost reply + retry is applied once). Every refusal is
 * shown — next to its field when the server names one (details.field, marked aria-invalid), else at the top. A link
 * that did not go out on every channel after an edit is reported as a warning, never hidden; "no link sent" (campaign
 * closed / every card scratched — `linkNotSent`) is a neutral info banner.
 * The list is refreshed (onStale) after "This redemption was already deleted" (409 — the row is stale) and when the
 * dialog is closed after an UNKNOWN outcome (no reply / 5xx — the change may have happened).
 * Own Radix dialog (not the shared Modal) so that: the summary / confirm lines are the dialog's description; Escape,
 * an outside click or Close while a request is in flight keeps the dialog open with a visible "Working… please wait";
 * and after a success focus is NOT pulled back to the Edit/Delete button (the page focuses its outcome banner).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { scratchOutletsApi, outletListLabel, type ScratchOutletListRow } from '@/lib/scratch/outlets';
import { istDateTime, progressLabel } from '@/lib/scratch/reports';
import {
  MANAGE_REASON_MAX,
  MANAGE_REASON_MIN,
  MOBILE_FIELD_ERROR,
  isAlreadyDeleted,
  manageRedemptionApi,
  newRequestId,
  normalizeMobileInput,
  reasonProblem,
  refusalField,
  type EditRedemptionBody,
  type ManageField,
  type ManageRedemption,
} from '@/lib/scratch/manage-redemption';
import { ErrorBox, Loading } from '../../_components/scratch-shared';
import { measureOf } from '@/lib/scratch/measure';
import { channelName } from '../../_components/resend-choice';

/** What the page shows after a successful delete / edit (the dialog itself closes). */
export interface ManageOutcome {
  /** success = done; warning = done/refused with something to act on (role=alert); info = done, neutral note (no link sent). */
  tone: 'success' | 'warning' | 'info';
  lines: string[];
}

type Mode = 'edit' | 'delete';
type LoadState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: ManageRedemption };
type FieldErrors = Partial<Record<ManageField, string>>;

const INPUT = 'mt-1 min-h-11 w-full rounded-lg border px-3 py-2 text-sm';
const TAP = 'min-h-11';

export function ManageRedemptionActions({
  campaignId,
  redemptionId,
  refLabel,
  onDone,
  onStale,
}: {
  campaignId: string;
  redemptionId: string;
  refLabel: string;
  onDone: (o: ManageOutcome) => void;
  /** Refresh the list: the row may be stale (already deleted elsewhere / an unknown outcome when the dialog closes). */
  onStale: () => void;
}) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  // A close (Escape / outside click / Close) was attempted while a request is in flight → visible "please wait" cue.
  const [nudge, setNudge] = useState(false);
  // One idempotency key per OPENED dialog — every retry of that dialog reuses it.
  const requestId = useRef<string>('');
  const gen = useRef(0);
  // The last submit got NO definite answer (no reply / 5xx): the change may have happened → refresh the list on close.
  const unknownOutcome = useRef(false);
  // Closed because the action finished: the page focuses its outcome banner — don't send focus back to the button.
  const closedByOutcome = useRef(false);

  useEffect(() => {
    if (!busy) setNudge(false);
  }, [busy]);

  const fetchManage = useCallback(async () => {
    const g = gen.current;
    setLoad({ status: 'loading' });
    const r = await manageRedemptionApi.get(campaignId, redemptionId);
    if (g !== gen.current) return; // the dialog was closed / reopened meanwhile
    setLoad(r.ok ? { status: 'ready', data: r.data } : { status: 'error', message: r.message });
  }, [campaignId, redemptionId]);

  const open = (m: Mode) => {
    gen.current += 1;
    requestId.current = newRequestId();
    unknownOutcome.current = false;
    closedByOutcome.current = false;
    setBusy(false);
    setNudge(false);
    setMode(m);
    void fetchManage();
  };
  const close = () => {
    if (busy) {
      setNudge(true); // no closing mid-request — the result must be seen; say so instead of ignoring the key
      return;
    }
    gen.current += 1;
    setMode(null);
    if (unknownOutcome.current) {
      unknownOutcome.current = false;
      onStale();
    }
  };
  const finished = (o: ManageOutcome) => {
    gen.current += 1;
    unknownOutcome.current = false;
    closedByOutcome.current = true;
    setBusy(false);
    setMode(null);
    onDone(o);
  };
  const holdWhileBusy = (e: Event) => {
    if (!busy) return;
    e.preventDefault();
    setNudge(true);
  };

  return (
    <>
      <Button type="button" size="sm" variant="outline" className={`${TAP} sm:min-h-0`} onClick={() => open('edit')} data-testid={`manage-edit-${refLabel}`}>
        Edit
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={`${TAP} sm:min-h-0 border-red-300 text-red-700 hover:bg-red-50`}
        onClick={() => open('delete')}
        data-testid={`manage-delete-${refLabel}`}
      >
        Delete
      </Button>
      <Dialog.Root open={mode !== null} onOpenChange={(o) => !o && close()}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
          <Dialog.Content
            // Full width on a phone (360px): small side gaps, less padding; the usual dialog from sm up.
            className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-full max-w-[calc(100vw-1rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl bg-white p-4 shadow-xl sm:max-w-lg sm:p-6 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95"
            onEscapeKeyDown={holdWhileBusy}
            onInteractOutside={holdWhileBusy}
            onCloseAutoFocus={(e) => {
              if (closedByOutcome.current) {
                closedByOutcome.current = false;
                e.preventDefault(); // the page moves focus to its outcome banner
              }
            }}
          >
            <div className="mb-4 flex items-start justify-between gap-4">
              <Dialog.Title className="text-lg font-semibold text-gray-900">{mode === 'delete' ? `Delete redemption ${refLabel}?` : `Edit redemption ${refLabel}`}</Dialog.Title>
              <button
                type="button"
                onClick={close}
                className="-m-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600"
                aria-label="Close"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
            <p aria-live="polite" role="status" className={nudge && busy ? 'mb-3 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-medium text-blue-900' : 'sr-only'} data-testid="manage-busy-cue">
              {nudge && busy ? 'Working… please wait — this closes by itself when the server answers.' : ''}
            </p>
            {mode !== null && (
              <div data-testid="manage-dialog">
                {load.status === 'loading' && (
                  <Dialog.Description asChild>
                    <div>
                      <Loading label="Checking this redemption…" />
                    </div>
                  </Dialog.Description>
                )}
                {load.status === 'error' && (
                  <div className="space-y-3">
                    <Dialog.Description className="sr-only">Couldn&apos;t load this redemption.</Dialog.Description>
                    <ErrorBox message={`Couldn't load this redemption: ${load.message}`} onRetry={() => void fetchManage()} />
                    <CloseRow onClose={close} />
                  </div>
                )}
                {load.status === 'ready' && (
                  <Body
                    mode={mode}
                    data={load.data}
                    campaignId={campaignId}
                    redemptionId={redemptionId}
                    requestId={requestId.current}
                    busy={busy}
                    setBusy={setBusy}
                    onClose={close}
                    onFinished={finished}
                    onUnknown={(u) => {
                      unknownOutcome.current = u;
                    }}
                  />
                )}
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function CloseRow({ onClose, label = 'Close' }: { onClose: () => void; label?: string }) {
  return (
    <div className="flex justify-end">
      <Button type="button" variant="outline" size="sm" className={TAP} onClick={onClose}>
        {label}
      </Button>
    </div>
  );
}

function Body(props: {
  mode: Mode;
  data: ManageRedemption;
  campaignId: string;
  redemptionId: string;
  requestId: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onClose: () => void;
  onFinished: (o: ManageOutcome) => void;
  /** Whether the last submit's outcome is unknown (no reply / 5xx). */
  onUnknown: (unknown: boolean) => void;
}) {
  const { data, mode, onClose } = props;
  const r = data.redemption;
  if (r.deleted) {
    return (
      <div className="space-y-3">
        <Dialog.Description role="status" className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-800" data-testid="manage-deleted">
          This redemption was deleted by Gifsy: {r.deleted.reason}
        </Dialog.Description>
        <CloseRow onClose={onClose} />
      </div>
    );
  }
  if (data.locked) {
    return (
      <div className="space-y-3">
        <Dialog.Description role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900" data-testid="manage-locked">
          {data.lockedMessage || 'Locked — a card of this redemption is already in a payment file. It can no longer be changed.'}
        </Dialog.Description>
        <CloseRow onClose={onClose} />
      </div>
    );
  }
  return mode === 'delete' ? <DeleteForm {...props} /> : <EditForm {...props} />;
}

/** Summary of the redemption both forms show at the top. */
function Summary({ data }: { data: ManageRedemption }) {
  const r = data.redemption;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-gray-700" data-testid="manage-summary">
      <dt className="text-gray-500">Outlet</dt>
      <dd className="break-words">{r.outlet.display}</dd>
      <dt className="text-gray-500">Cards</dt>
      <dd>
        {r.cardCount} · {r.club.name}
      </dd>
      <dt className="text-gray-500">Outlet progress</dt>
      <dd data-testid="manage-progress">{progressLabel(r.outletProgress)}</dd>
      <dt className="text-gray-500">Redeemed by</dt>
      <dd className="break-words">
        {r.rep.name}
        {r.rep.employeeCode ? ` (${r.rep.employeeCode})` : ''} · {istDateTime(r.createdAt)}
      </dd>
    </dl>
  );
}

function TopError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" data-testid="manage-error">
      {message}
    </p>
  );
}

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className="mt-1 text-xs text-red-700">
      {message}
    </p>
  );
}

/** "No reply" (status 0) or a server error (5xx): the change MAY have gone through — say so; retrying is safe. */
const outcomeUnknown = (r: { status?: number }) => !r.status || r.status >= 500;
const UNKNOWN_NOTE = 'It may or may not have been saved. Pressing the button again is safe — the same request is never applied twice.';

function ReasonField({
  value,
  onChange,
  error,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string;
  disabled: boolean;
}) {
  const n = value.trim().length;
  return (
    <div>
      <label htmlFor="manage-reason" className="block text-sm font-medium text-gray-800">
        Reason (required)
      </label>
      <textarea
        id="manage-reason"
        className={`${INPUT} ${error ? 'border-red-400' : 'border-gray-300'}`}
        rows={3}
        maxLength={MANAGE_REASON_MAX}
        value={value}
        disabled={disabled}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={`manage-reason-rule${error ? ' manage-reason-error' : ''}`}
        onChange={(e) => onChange(e.target.value)}
      />
      <p id="manage-reason-rule" className={`mt-1 text-xs ${n > 0 && n < MANAGE_REASON_MIN ? 'text-amber-800' : 'text-gray-500'}`}>
        {n}/{MANAGE_REASON_MAX} characters — at least {MANAGE_REASON_MIN}. Visible to the rep and their managers in card history.
      </p>
      <FieldError id="manage-reason-error" message={error} />
    </div>
  );
}

// ── Delete ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** The server's own confirm lines ("…cannot be undone." stands out); the older single `text` only when lines are absent. */
function DeleteConfirm({ data }: { data: ManageRedemption }) {
  const lines = (data.deletePreview.lines ?? []).filter((l) => l.trim());
  if (lines.length === 0) {
    return (
      <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900" data-testid="delete-preview">
        {data.deletePreview.text}
      </p>
    );
  }
  return (
    <ul className="list-disc space-y-1 rounded-lg border border-red-200 bg-red-50 py-2 pl-7 pr-3 text-sm text-red-900" aria-label="What deleting does" data-testid="delete-preview">
      {lines.map((l, i) =>
        /cannot be undone/i.test(l) ? (
          <li key={i} className="font-bold text-red-800" data-testid="delete-undone">
            <span aria-hidden="true">⚠ </span>
            {l}
          </li>
        ) : (
          <li key={i}>{l}</li>
        ),
      )}
    </ul>
  );
}

function DeleteForm({ data, campaignId, redemptionId, requestId, busy, setBusy, onClose, onFinished, onUnknown }: Parameters<typeof Body>[0]) {
  const [reason, setReason] = useState('');
  const [top, setTop] = useState<string | null>(null);
  const [fieldErr, setFieldErr] = useState<FieldErrors>({});
  const reasonBad = reasonProblem(reason);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (reasonBad) return setFieldErr({ reason: reasonBad });
    setTop(null);
    setFieldErr({});
    setBusy(true);
    const r = await manageRedemptionApi.remove(campaignId, redemptionId, { reason: reason.trim(), requestId });
    setBusy(false);
    if (!r.ok) {
      onUnknown(outcomeUnknown(r));
      // Deleted meanwhile (another tab / person): the row is stale — say so on the page and refresh the list.
      if (isAlreadyDeleted(r)) return onFinished({ tone: 'warning', lines: [r.message, 'The list has been refreshed.'] });
      const f = refusalField(r.details);
      if (f === 'reason') return setFieldErr({ reason: r.message });
      return setTop(outcomeUnknown(r) ? `The delete was not confirmed: ${r.message} ${UNKNOWN_NOTE}` : r.message);
    }
    onFinished({ tone: 'success', lines: [r.data.message] });
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-4" aria-label="Delete redemption" noValidate>
      <Dialog.Description asChild>
        <div className="space-y-3">
          <Summary data={data} />
          <DeleteConfirm data={data} />
        </div>
      </Dialog.Description>
      <TopError message={top} />
      <ReasonField value={reason} onChange={setReason} error={fieldErr.reason} disabled={busy} />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className={TAP} onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" className={TAP} disabled={busy || reasonBad !== null}>
          {busy ? 'Working…' : 'Delete redemption'}
        </Button>
      </div>
    </form>
  );
}

// ── Edit ─────────────────────────────────────────────────────────────────────────────────────────────────────────

type OutletChoice = 'keep' | 'list' | 'code' | 'new';
const MOBILE_RE = /^\d{10}$/;

function EditForm({ data, campaignId, redemptionId, requestId, busy, setBusy, onClose, onFinished, onUnknown }: Parameters<typeof Body>[0]) {
  const r = data.redemption;
  // Purchase-value campaigns (owner 2026-12-17) say "purchase value" where CASES campaigns say "cases".
  const valueMode = measureOf(data) === 'VALUE_INR';
  const fixLine = valueMode
    ? 'Purchase value cannot be edited. To fix the purchase value, delete this redemption and redo it.'
    : 'Cases cannot be edited. To fix cases, delete this redemption and redo it.';
  const fixHint = valueMode ? 'To fix the purchase value, delete this redemption and redo it.' : 'To fix cases, delete this redemption and redo it.';
  const [mobile, setMobile] = useState(r.mobile);
  const [choice, setChoice] = useState<OutletChoice>('keep');
  const [q, setQ] = useState('');
  const [search, setSearch] = useState<{ status: 'idle' } | { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; rows: ScratchOutletListRow[]; total: number }>({
    status: 'idle',
  });
  const [picked, setPicked] = useState<ScratchOutletListRow | null>(null);
  const [code, setCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newBeat, setNewBeat] = useState('');
  const [reason, setReason] = useState('');
  const [top, setTop] = useState<string | null>(null);
  const [fieldErr, setFieldErr] = useState<FieldErrors>({});
  const searchGen = useRef(0);

  const runSearch = async () => {
    const g = ++searchGen.current;
    setSearch({ status: 'loading' });
    const res = await scratchOutletsApi.list(campaignId, { q, pageSize: 20 });
    if (g !== searchGen.current) return;
    setSearch(res.ok ? { status: 'ready', rows: res.data.rows, total: res.data.total } : { status: 'error', message: res.message });
  };

  /** The changed fields only (or the plain-words problem that stops the submit). Pure over the form state. */
  const build = (): { body: Omit<EditRedemptionBody, 'reason' | 'requestId'>; errors: FieldErrors } => {
    const body: Omit<EditRedemptionBody, 'reason' | 'requestId'> = {};
    const errors: FieldErrors = {};
    const m = mobile.trim();
    if (m !== r.mobile.trim()) {
      if (!MOBILE_RE.test(m)) errors.mobile = MOBILE_FIELD_ERROR;
      else body.mobile = m;
    }
    if (choice === 'list') {
      if (!picked) errors.outlet = 'Pick the correct outlet from the search results.';
      else if (picked.id !== r.outlet.id) body.outletId = picked.id;
    } else if (choice === 'code') {
      const c = code.trim();
      if (!c) errors.outlet = 'Type the correct outlet ID.';
      else if (c !== r.outlet.outletCode) body.outletCode = c;
    } else if (choice === 'new') {
      if (!newName.trim()) errors.newOutletName = 'Write the outlet name.';
      else body.newOutletName = newName.trim();
      if (!newBeat.trim()) errors.newOutletBeat = 'Write the beat.';
      else body.newOutletBeat = newBeat.trim();
    }
    return { body, errors };
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTop(null);
    const { body, errors } = build();
    const rb = reasonProblem(reason);
    if (rb) errors.reason = rb;
    if (Object.keys(errors).length > 0) return setFieldErr(errors);
    setFieldErr({});
    if (Object.keys(body).length === 0) return setTop(`Nothing changed — change the outlet mobile or the outlet first. ${fixHint}`);
    setBusy(true);
    const res = await manageRedemptionApi.edit(campaignId, redemptionId, { ...body, reason: reason.trim(), requestId });
    setBusy(false);
    if (!res.ok) {
      onUnknown(outcomeUnknown(res));
      if (isAlreadyDeleted(res)) return onFinished({ tone: 'warning', lines: [res.message, 'The list has been refreshed.'] });
      const f = refusalField(res.details);
      if (f) return setFieldErr({ [f]: res.message });
      return setTop(outcomeUnknown(res) ? `The change was not confirmed: ${res.message} ${UNKNOWN_NOTE}` : res.message);
    }
    // Saved, but no new link went out (campaign closed / every card already scratched) — the server's message says so.
    if (res.data.linkNotSent) return onFinished({ tone: 'info', lines: [res.data.message] });
    // Saved, but the new link's send outcome is NOT known yet (a retry answered while it was being sent) — amber, never
    // green, never "not sent": the server's message says to check delivery before pressing Resend.
    if (res.data.linkPending) return onFinished({ tone: 'warning', lines: [res.data.message] });
    const lines = [res.data.message];
    const link = res.data.link;
    if (link && !link.allSent) {
      lines.push('The outlet’s new link did not go out on every channel:');
      for (const f of link.failures) lines.push(`${f.channel === 'WHATSAPP' || f.channel === 'SMS' ? channelName(f.channel) : f.channel}: not sent — ${f.error || f.status}`);
      if (link.failures.length === 0) lines.push('No channel reported success. Use “Send a new link” on this redemption.');
    }
    onFinished({ tone: link && !link.allSent ? 'warning' : 'success', lines });
  };

  const upi = data.upiCorrection;
  const radio = (value: OutletChoice, label: string) => (
    <label className={`flex items-center gap-2 text-sm text-gray-800 ${TAP}`}>
      <input type="radio" name="manage-outlet-choice" value={value} checked={choice === value} onChange={() => setChoice(value)} disabled={busy} className="h-5 w-5" />
      {label}
    </label>
  );

  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-4" aria-label="Edit redemption" noValidate>
      <Dialog.Description asChild>
        <div>
          <Summary data={data} />
        </div>
      </Dialog.Description>
      <TopError message={top} />

      <div>
        <label htmlFor="manage-mobile" className="block text-sm font-medium text-gray-800">
          Outlet mobile
        </label>
        <input
          id="manage-mobile"
          type="tel"
          inputMode="numeric"
          autoComplete="off"
          className={`${INPUT} ${fieldErr.mobile ? 'border-red-400' : 'border-gray-300'}`}
          value={mobile}
          disabled={busy}
          aria-invalid={fieldErr.mobile ? 'true' : undefined}
          aria-describedby={fieldErr.mobile ? 'manage-mobile-error' : undefined}
          onChange={(e) => {
            // Pasted "+91 98765 43210" / "098765 43210" → 9876543210; any other number over 10 digits is kept as typed
            // with an error — never silently cut to 10 digits.
            const n = normalizeMobileInput(e.target.value);
            setMobile(n.value);
            setFieldErr((f) => {
              const rest = { ...f };
              delete rest.mobile;
              return n.error ? { ...rest, mobile: n.error } : rest;
            });
          }}
        />
        <FieldError id="manage-mobile-error" message={fieldErr.mobile} />
        {/* Owner 2026-12-15: changing the mobile clears the UPI entered through the old link — said before Save. */}
        {data.mobileEditUpiNotice && mobile.trim() !== r.mobile.trim() && (
          <p className="mt-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-900" role="status" data-testid="mobile-upi-notice">
            {data.mobileEditUpiNotice}
          </p>
        )}
      </div>

      <fieldset className="space-y-1" aria-describedby={fieldErr.outlet ? 'manage-outlet-error' : undefined}>
        <legend className="text-sm font-medium text-gray-800">Outlet</legend>
        <p className="text-xs text-gray-600 break-words">Now: {r.outlet.display}</p>
        {radio('keep', 'Keep this outlet')}
        {radio('list', 'Move to an outlet from the list')}
        {choice === 'list' && (
          <div className="space-y-2 pl-7">
            <div className="flex gap-2">
              <label className="sr-only" htmlFor="manage-outlet-q">
                Search outlets
              </label>
              <input
                id="manage-outlet-q"
                type="search"
                placeholder="Outlet ID, name or mobile"
                className={`${INPUT} mt-0 ${fieldErr.outlet ? 'border-red-400' : 'border-gray-300'}`}
                aria-invalid={fieldErr.outlet ? 'true' : undefined}
                aria-describedby={fieldErr.outlet ? 'manage-outlet-error' : undefined}
                value={q}
                disabled={busy}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void runSearch();
                  }
                }}
              />
              <Button type="button" variant="outline" className={TAP} onClick={() => void runSearch()} disabled={busy || search.status === 'loading'}>
                {search.status === 'loading' ? 'Searching…' : 'Search'}
              </Button>
            </div>
            {search.status === 'error' && <ErrorBox message={`Outlet search failed: ${search.message}`} onRetry={() => void runSearch()} />}
            {search.status === 'ready' &&
              (search.rows.length === 0 ? (
                <p className="text-xs text-gray-600" role="status">
                  No outlet matches “{q.trim()}”. Check the spelling, or choose “Type an outlet ID”.
                </p>
              ) : (
                <ul className="max-h-60 space-y-1 overflow-y-auto" aria-label="Outlet search results">
                  {search.rows.map((o) => {
                    const current = o.id === r.outlet.id;
                    const sel = picked?.id === o.id;
                    return (
                      <li key={o.id}>
                        <button
                          type="button"
                          aria-pressed={sel}
                          disabled={busy}
                          onClick={() => setPicked(o)}
                          className={`${TAP} w-full rounded-lg border px-3 py-2 text-left text-sm ${sel ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'}`}
                        >
                          <span className="block break-words text-gray-900">{outletListLabel(o.name, o.outletCode)}</span>
                          <span className="block text-xs text-gray-500">
                            {[o.beatName ? `Beat ${o.beatName}` : null, o.inList ? null : 'not in list', current ? 'current outlet' : null].filter(Boolean).join(' · ')}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                  {search.total > search.rows.length && (
                    <li className="text-xs text-gray-500">
                      Showing {search.rows.length} of {search.total} — type more of the name or ID to narrow it down.
                    </li>
                  )}
                </ul>
              ))}
            {picked && (
              <p className="text-xs text-gray-700" data-testid="manage-picked">
                Chosen: {outletListLabel(picked.name, picked.outletCode)}
                {picked.id === r.outlet.id ? ' — this is the current outlet (no change)' : ''}
              </p>
            )}
          </div>
        )}
        {radio('code', 'Type an outlet ID (not in the list)')}
        {choice === 'code' && (
          <div className="pl-7">
            <label htmlFor="manage-outlet-code" className="block text-xs text-gray-600">
              Outlet ID
            </label>
            <input
              id="manage-outlet-code"
              className={`${INPUT} ${fieldErr.outlet ? 'border-red-400' : 'border-gray-300'}`}
              aria-invalid={fieldErr.outlet ? 'true' : undefined}
              aria-describedby={fieldErr.outlet ? 'manage-outlet-error' : undefined}
              value={code}
              disabled={busy}
              autoComplete="off"
              onChange={(e) => setCode(e.target.value)}
            />
          </div>
        )}
        {data.outletMapping && radio('new', 'New outlet with no ID')}
        {data.outletMapping && choice === 'new' && (
          <div className="space-y-2 pl-7">
            <div>
              <label htmlFor="manage-new-name" className="block text-xs text-gray-600">
                Outlet name
              </label>
              <input
                id="manage-new-name"
                className={`${INPUT} ${fieldErr.newOutletName ? 'border-red-400' : 'border-gray-300'}`}
                value={newName}
                disabled={busy}
                aria-invalid={fieldErr.newOutletName || fieldErr.outlet ? 'true' : undefined}
                aria-describedby={[fieldErr.newOutletName ? 'manage-new-name-error' : '', fieldErr.outlet ? 'manage-outlet-error' : ''].filter(Boolean).join(' ') || undefined}
                onChange={(e) => setNewName(e.target.value)}
              />
              <FieldError id="manage-new-name-error" message={fieldErr.newOutletName} />
            </div>
            <div>
              <label htmlFor="manage-new-beat" className="block text-xs text-gray-600">
                Beat
              </label>
              <input
                id="manage-new-beat"
                className={`${INPUT} ${fieldErr.newOutletBeat ? 'border-red-400' : 'border-gray-300'}`}
                value={newBeat}
                disabled={busy}
                aria-invalid={fieldErr.newOutletBeat ? 'true' : undefined}
                aria-describedby={fieldErr.newOutletBeat ? 'manage-new-beat-error' : undefined}
                onChange={(e) => setNewBeat(e.target.value)}
              />
              <FieldError id="manage-new-beat-error" message={fieldErr.newOutletBeat} />
            </div>
          </div>
        )}
        <FieldError id="manage-outlet-error" message={fieldErr.outlet} />
      </fieldset>

      <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 space-y-1">
        <p>
          UPI ID now: {upi.upiId || 'not given yet'}.{' '}
          <Link href={`/scratch/payments?c=${encodeURIComponent(campaignId)}`} className="font-medium text-blue-700 underline underline-offset-2" data-testid="manage-upi-link">
            Change UPI ID
          </Link>{' '}
          — on Payments, find outlet {upi.outletCode || '(no ID yet)'} under “Correct an outlet’s UPI ID”.
        </p>
        <p>{fixLine}</p>
      </div>

      <ReasonField value={reason} onChange={setReason} error={fieldErr.reason} disabled={busy} />

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className={TAP} onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" className={TAP} disabled={busy || reasonProblem(reason) !== null}>
          {busy ? 'Working…' : 'Save changes'}
        </Button>
      </div>
    </form>
  );
}
