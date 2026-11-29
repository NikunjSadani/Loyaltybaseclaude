'use client';

import React, { useState } from 'react';
import { AlertTriangle, Copy, Download } from 'lucide-react';
import { downloadBlob } from '@/lib/download';

/**
 * KYC-GOV-REGISTRATION-DESIGN.md §9 / §14-3 (owner rule "no silent pass-through").
 *
 * A non-GST child outlet of a parent–child group is invoiced on its GROUP's GSTIN. When that GSTIN could not be used
 * (the group has none, the PAN inside it does not match the outlet's PAN, the outlet is set to Unregistered, or the
 * group's registration type isn't known yet) the API lists the outlet in a `gstFlags`
 * array (`invoiceGstFlags` on the credits confirm, `tdsRaisedOnPaid.gstFlags` on the UTR apply). This alert shows that
 * list LOUDLY — its own alert, separate from the "released GST" warnings. The API's reason already masks the PAN
 * (last 4 only); it is shown as provided. The payout-download summary's `invoiceGstFlags` (TDS invoices that WILL be
 * raised without GST when the payout is paid) uses context 'tds-download'.
 *
 * Rows are grouped by the check that failed, each group with its own accurate heading and next step.
 *
 * Absent / empty list → renders nothing (screens are exactly as before).
 */

export interface InvoiceGstFlag {
  outletCode: string;
  reason: string;
}

/** Above this many outlets the list also offers Copy / Download. */
const LIST_TOOLS_THRESHOLD = 10;

/** Reason prefixes the API adds; the group heading already says it, so the row shows the plain reason after it. */
const WITHOUT_GST_RE = /^(?:TDS invoice issued|Invoiced|TDS invoice \(raised when paid\) will be issued) without GST\s*—\s*/;
/** generateForBatch: the outlet was linked to this month's invoice that already went out without GST (its own group). */
const LINKED_RE = /^Linked to this month's existing invoice issued without GST\s*—\s*/;

/**
 * Which check failed — read from the reason text invoice-gst-identity.ts writes (mirrors the API digest's
 * `invoiceGstCheckOf`). Anything unrecognised falls into GROUP_GSTIN (the generic "group GSTIN couldn't be used").
 */
export type InvoiceGstFlagKind = 'LINKED' | 'UNREGISTERED' | 'TYPE_NOT_SET' | 'GROUP_GSTIN';

export function invoiceGstFlagKind(reason: string): InvoiceGstFlagKind {
  if (LINKED_RE.test(reason)) return 'LINKED';
  if (/set to Unregistered/i.test(reason)) return 'UNREGISTERED';
  if (/registration type not set yet/i.test(reason) || /\bParent\b.*GST Registration Type isn['\u2019]t set/i.test(reason)) {
    return 'TYPE_NOT_SET';
  }
  return 'GROUP_GSTIN';
}

/** Tolerant read of a `gstFlags` value from an API response: [] for anything that is not a list of flags. */
export function readInvoiceGstFlags(v: unknown): InvoiceGstFlag[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r) => ({
      outletCode: typeof r.outletCode === 'string' ? r.outletCode : String(r.outletCode ?? ''),
      reason: typeof r.reason === 'string' ? r.reason : '',
    }))
    .filter((f) => f.outletCode !== '' || f.reason !== '');
}

/**
 * The next step for ONE reason (UI audit round 3 — per reason, not per group: a group can mix causes). `fallback` is
 * the group's generic step, used when the reason text is not one of the known ones.
 */
export function invoiceGstNextStep(reason: string, fallback: string): string {
  if (/\bParent\b.*GST Registration Type isn['\u2019]t set/i.test(reason)) return 'Set Regular/Composition on the parent (Owner Groups).';
  if (/registration type not set yet/i.test(reason)) return "Approve an outlet holding that GSTIN (it sets the group's type).";
  if (/no valid GSTIN/i.test(reason)) return 'Add a GSTIN to the group (parent or a member) or set this outlet to Unregistered.';
  if (/does not match the PAN/i.test(reason)) return "Correct the outlet's PAN (it must match the PAN inside the group GSTIN).";
  if (/set to Unregistered/i.test(reason)) return "Review the outlet's GST Registration Type.";
  return fallback;
}

/** The distinct next steps of a group's rows, in first-seen order. */
function distinctNextSteps(flags: InvoiceGstFlag[], fallback: string): string[] {
  return [...new Set(flags.map((f) => invoiceGstNextStep(f.reason, fallback)))];
}

function plainReason(reason: string): string {
  const r = reason.replace(LINKED_RE, '').replace(WITHOUT_GST_RE, '').trim();
  if (!r) return 'reason not given';
  return r.charAt(0).toUpperCase() + r.slice(1);
}

function csvCell(v: string): string {
  // Leading = + - @ would run as a formula in Excel — prefix a quote (CSV injection guard).
  const safe = /^[=+\-@]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;
}

function FlagList({
  flags,
  heading,
  nextStep,
  testId,
  fileName,
}: {
  flags: InvoiceGstFlag[];
  heading: string;
  /** Distinct next steps for this group's rows (one line, or a list when the rows mix causes). */
  nextStep: string[];
  testId: string;
  fileName: string;
}) {
  const [copyNote, setCopyNote] = useState('');
  const rows = flags.map((f) => ({ outletCode: f.outletCode || '(no outlet code)', reason: plainReason(f.reason) }));
  const showTools = rows.length > LIST_TOOLS_THRESHOLD;

  const asText = () => rows.map((r) => `${r.outletCode}\t${r.reason}`).join('\n');

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(`Outlet code\tReason\n${asText()}`);
      setCopyNote('List copied.');
    } catch {
      setCopyNote("Couldn't copy — use Download instead.");
    }
  };

  const handleDownload = () => {
    const csv = ['Outlet code,Reason', ...rows.map((r) => `${csvCell(r.outletCode)},${csvCell(r.reason)}`)].join('\r\n');
    downloadBlob(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }), fileName);
  };

  return (
    <div data-testid={testId} className="space-y-1.5">
      <p className="text-[11px] font-semibold text-red-800 flex items-start gap-1.5">
        <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" aria-hidden="true" />
        <span>{heading}</span>
      </p>
      <ul className="space-y-0.5 max-h-48 overflow-y-auto pl-5">
        {rows.map((r, i) => (
          <li key={`${r.outletCode}-${i}`} className="text-[11px] text-gray-700 flex items-start gap-1.5">
            <span className="font-mono text-gray-800 whitespace-nowrap">{r.outletCode}</span>
            <span className="text-gray-400" aria-hidden="true">—</span>
            <span>{r.reason}</span>
          </li>
        ))}
      </ul>
      {nextStep.length === 1 ? (
        <p className="text-[11px] text-red-700 pl-5" data-testid={`${testId}-next-step`}>{nextStep[0]}</p>
      ) : (
        <div className="text-[11px] text-red-700 pl-5" data-testid={`${testId}-next-step`}>
          <p>What to fix:</p>
          <ul className="list-disc pl-4 space-y-0.5">
            {nextStep.map((n) => <li key={n}>{n}</li>)}
          </ul>
        </div>
      )}
      {showTools && (
        <div className="flex items-center gap-2 pl-5 flex-wrap">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="flex items-center gap-1 text-[11px] px-2 py-1 rounded border border-red-200 bg-white text-red-700 hover:bg-red-50"
          >
            <Copy className="w-3 h-3" aria-hidden="true" /> Copy list
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="flex items-center gap-1 text-[11px] px-2 py-1 rounded border border-red-200 bg-white text-red-700 hover:bg-red-50"
          >
            <Download className="w-3 h-3" aria-hidden="true" /> Download list (CSV)
          </button>
          {copyNote && <span className="text-[11px] text-gray-600" role="status">{copyNote}</span>}
        </div>
      )}
    </div>
  );
}

type Context = 'invoice' | 'tds' | 'tds-download';

/** "N outlets were invoiced without GST" / "… got their TDS invoice without GST" / "… will be issued without GST". */
function withoutGstPhrase(n: number, context: Context): string {
  if (context === 'tds-download') {
    return `${plural(n, "outlet's TDS invoice (raised when paid) will", "outlets' TDS invoices (raised when paid) will")} be issued without GST`;
  }
  if (context === 'tds') return `${plural(n, 'outlet got its TDS invoice', 'outlets got their TDS invoice')} without GST`;
  return `${plural(n, 'outlet was', 'outlets were')} invoiced without GST`;
}

const GROUPS: Array<{ kind: Exclude<InvoiceGstFlagKind, 'LINKED'>; testId: string; file: string; why: string; nextStep: string }> = [
  {
    kind: 'GROUP_GSTIN',
    testId: 'invoice-gst-flags-group-gstin',
    file: 'group-gstin-not-used',
    why: "the group GSTIN couldn't be used",
    nextStep: "Fix the outlet's KYC (PAN) or the group's GSTIN.", // fallback for an unrecognised reason
  },
  {
    kind: 'UNREGISTERED',
    testId: 'invoice-gst-flags-unregistered',
    file: 'outlet-set-unregistered',
    why: 'the outlet is set to Unregistered although its group has a GSTIN',
    nextStep: "Review the outlet's GST Registration Type.",
  },
  {
    kind: 'TYPE_NOT_SET',
    testId: 'invoice-gst-flags-type-not-set',
    file: 'group-type-not-set',
    why: "the group's Regular/Composition type isn't set",
    nextStep: 'Approve an outlet holding the group GSTIN, or set the type on the parent.',
  },
];

/**
 * The alert. `context` picks the wording: 'invoice' (visibility invoices — Generate / credits confirm), 'tds'
 * (194C TDS invoices raised on payment at UTR apply) or 'tds-download' (bank file: TDS invoices that will be raised
 * when the payout is paid).
 */
export function InvoiceGstFlags({
  flags,
  context = 'invoice',
}: {
  flags: InvoiceGstFlag[] | undefined | null;
  context?: Context;
}) {
  const list = readInvoiceGstFlags(flags);
  if (list.length === 0) return null;

  const byKind = (k: InvoiceGstFlagKind) => list.filter((f) => invoiceGstFlagKind(f.reason) === k);
  const linked = byKind('LINKED');
  const filePrefix = context === 'invoice' ? '' : 'tds-';

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="invoice-gst-flags"
      className="w-full bg-red-50 border border-red-300 rounded-lg p-3 text-left space-y-3"
    >
      {GROUPS.map((g) => {
        const rows = byKind(g.kind);
        if (rows.length === 0) return null;
        return (
          <FlagList
            key={g.kind}
            flags={rows}
            testId={g.testId}
            fileName={`${filePrefix}${g.file}.csv`}
            heading={`${withoutGstPhrase(rows.length, context)} — ${g.why}:`}
            nextStep={distinctNextSteps(rows, g.nextStep)}
          />
        );
      })}
      {linked.length > 0 && (
        <FlagList
          flags={linked}
          testId="invoice-gst-flags-linked"
          fileName={`${filePrefix}linked-to-invoice-without-gst.csv`}
          heading={`${plural(linked.length, 'outlet was', 'outlets were')} linked to this month's existing invoice, which was issued without GST:`}
          nextStep={distinctNextSteps(linked, "Fix the outlet's KYC as its reason says.")}
        />
      )}
      <p className="text-[11px] text-red-700" data-testid="invoice-gst-flags-next-step">
        {context === 'tds-download'
          ? "Make these fixes before the UTR results are applied — the TDS invoice is raised from the outlet's KYC when the payout is marked paid."
          : context === 'tds'
          ? 'A TDS invoice already issued is not changed automatically.'
          : 'After fixing, run Generate invoices for this month again — an invoice that is not yet paid or locked is refreshed.'}
      </p>
    </div>
  );
}
