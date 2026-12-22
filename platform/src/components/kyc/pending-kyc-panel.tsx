'use client';

import React from 'react';
import Link from '@/components/navigation/no-prefetch-link';
import { Clock, AlertCircle } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

/**
 * "This outlet already has a KYC waiting for approval" (owner 2026-12-17).
 *
 * Server contract: `/api/sales/outlets` rows carry `pendingKyc` (and the KYC detail `outletPendingKyc`) — computed with
 * the SAME predicate KycService.create uses to refuse a duplicate (api/src/kyc/kyc-pending.helper.ts). The wizard shows
 * this panel instead of the steps, so a rep never fills 4 steps only to be refused at "Send OTP".
 */
export interface PendingKyc {
  /** '' when this caller can't open the submission (or it isn't the row's own latest KYC). */
  kycId: string;
  status: string;
  submittedAt: string;
  submittedByName: string | null;
  awaitingName: string | null;
  awaitingRole: string;
  /** N1: the pending KYC was filed via ANOTHER outlet of the same owner (name null when hidden from this caller). */
  filedViaOutlet: { name: string | null; code: string | null } | null;
  /** Live hierarchy (2026-12-22): nobody live is left above the rep — Gifsy/admin action needed (staff only). */
  noActiveApprover?: boolean;
  /**
   * 2026-12-21: the SERVER says the viewer is the LIVE approver (its canAct — live hierarchy 2026-12-22). Only ever true
   * with a kycId the viewer can open.
   */
  awaitingYou: boolean;
}

/** Narrow an untrusted API value to PendingKyc (null when absent / malformed). */
export function asPendingKyc(v: unknown): PendingKyc | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.status !== 'string' || typeof o.awaitingRole !== 'string') return null;
  return {
    kycId: typeof o.kycId === 'string' ? o.kycId : '',
    status: o.status,
    submittedAt: typeof o.submittedAt === 'string' ? o.submittedAt : '',
    submittedByName: typeof o.submittedByName === 'string' && o.submittedByName.trim() ? o.submittedByName : null,
    awaitingName: typeof o.awaitingName === 'string' && o.awaitingName.trim() ? o.awaitingName : null,
    awaitingRole: o.awaitingRole,
    // Needs a link to act on — without an openable kycId it degrades to the neutral sentence.
    awaitingYou: o.awaitingYou === true && typeof o.kycId === 'string' && o.kycId !== '',
    filedViaOutlet: (() => {
      const f = o.filedViaOutlet as Record<string, unknown> | null | undefined;
      if (!f || typeof f !== 'object') return null;
      const name = typeof f.name === 'string' && f.name.trim() ? f.name : null;
      const code = typeof f.code === 'string' && f.code.trim() ? f.code : null;
      return name || code ? { name, code } : null;
    })(),
    ...(o.noActiveApprover === true ? { noActiveApprover: true } : {}),
  };
}

function formatDate(iso: string): string | null {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

/** "Sunil Kumar (Sales Officer)" · "the Gifsy KYC team" · "the ASM" (nobody resolvable). */
export function awaitingLabel(p: PendingKyc): string {
  if (p.awaitingName) return `${p.awaitingName} (${p.awaitingRole})`;
  return `the ${p.awaitingRole}`;
}

/** The one sentence shown on every surface. */
export function pendingKycSentence(p: PendingKyc): string {
  const date = formatDate(p.submittedAt);
  const submitted = date || p.submittedByName
    ? ` (submitted${date ? ` ${date}` : ''}${p.submittedByName ? ` by ${p.submittedByName}` : ''})`
    : '';
  // N1: KYC is owner-level — when it was filed via ANOTHER outlet of the same owner, say so (never "this outlet's").
  const via = p.filedViaOutlet ? [p.filedViaOutlet.name, p.filedViaOutlet.code].filter(Boolean).join(' · ') : '';
  const subject = p.filedViaOutlet ? `This owner's KYC${via ? ` (filed via ${via})` : ''}` : "This outlet's KYC";
  // Live hierarchy: nobody live above the rep — say so plainly (awaitingRole carries the server's loud message).
  if (p.noActiveApprover) {
    const msg = p.awaitingRole.replace(/\.\s*$/, '');
    return `${subject} is already submitted${submitted}, but ${msg.charAt(0).toLowerCase()}${msg.slice(1)}.`;
  }
  // 2026-12-21: never "waiting for approval by <your own name>" — the viewer IS the approver.
  if (p.awaitingYou) return `${subject} is waiting for your approval${submitted}.`;
  return `${subject} is already submitted and waiting for approval by ${awaitingLabel(p)}${submitted}.`;
}

/**
 * The line under the "Waiting for your approval" heading — the heading already says what; this says only WHEN/WHO
 * (+ the owner-level "filed via" note), so the panel never repeats the heading. "Submitted 10 Dec 2026 by Ishaan."
 */
export function awaitingYouDetail(p: PendingKyc): string {
  const date = formatDate(p.submittedAt);
  const via = p.filedViaOutlet ? [p.filedViaOutlet.name, p.filedViaOutlet.code].filter(Boolean).join(' · ') : '';
  const viaText = p.filedViaOutlet ? `This owner's KYC${via ? ` (filed via ${via})` : ''}. ` : '';
  const when = date || p.submittedByName
    ? `Submitted${date ? ` ${date}` : ''}${p.submittedByName ? ` by ${p.submittedByName}` : ''}.`
    : 'Open it to review and approve.';
  return `${viaText}${when}`;
}

/** Full-page panel used by /sales/kyc/new in place of the wizard. */
export function PendingKycPanel({ outletName, outletCode, pending }: { outletName: string; outletCode?: string; pending: PendingKyc }) {
  if (pending.awaitingYou) {
    return (
      <Card data-testid="kyc-pending-panel" className="border-amber-200">
        <CardContent className="pt-5 space-y-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
              <Clock className="h-5 w-5 text-amber-600" aria-hidden />
            </div>
            <div className="flex-1 min-w-0">
              <h2 className="text-base font-semibold text-gray-900">Waiting for your approval</h2>
              <p className="text-xs text-gray-500">{outletName}{outletCode ? ` · ${outletCode}` : ''}</p>
            </div>
          </div>
          <p className="text-sm text-gray-700" data-testid="kyc-pending-sentence">
            {awaitingYouDetail(pending)}
          </p>
          <div className="flex flex-col gap-2">
            <Link href={`/sales/kyc/${pending.kycId}`} className="block" data-testid="kyc-pending-review">
              <Button variant="primary" className="w-full">Review &amp; approve</Button>
            </Link>
            <Link href="/sales/kyc" className="block" data-testid="kyc-pending-back">
              <Button variant="outline" className="w-full">Back to KYC list</Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    );
  }
  return (
    <Card data-testid="kyc-pending-panel" className="border-amber-200">
      <CardContent className="pt-5 space-y-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
            <Clock className="h-5 w-5 text-amber-600" aria-hidden />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-base font-semibold text-gray-900">Awaiting approval</h2>
            <p className="text-xs text-gray-500">{outletName}{outletCode ? ` · ${outletCode}` : ''}</p>
          </div>
        </div>
        <p className="text-sm text-gray-700" data-testid="kyc-pending-sentence">
          {pendingKycSentence(pending)} Nothing to do here.
        </p>
        <div className="flex flex-col gap-2">
          {pending.kycId && (
            <Link href={`/sales/kyc/${pending.kycId}`} className="block" data-testid="kyc-pending-view">
              <Button variant="primary" className="w-full">View submission</Button>
            </Link>
          )}
          <Link href="/sales/kyc" className="block" data-testid="kyc-pending-back">
            <Button variant="outline" className="w-full">Back to KYC list</Button>
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}

export const PENDING_UNAVAILABLE_MSG =
  "Couldn't check whether this outlet already has a KYC waiting — you can continue; if one exists you'll be told before anything is sent.";
export const PENDING_UNASSIGNED_MSG = "This outlet isn't assigned to you any more.";

/**
 * I1 — the server couldn't read pending KYCs (`pendingKycUnavailable`). FAIL OPEN with a visible amber warning: the rep
 * may continue (POST /kyc's duplicate guard is the backstop and refuses before the OTP is sent). Retry re-checks;
 * N2: if the outlet is no longer in the rep's list, say so instead of a generic failure.
 */
export function PendingKycUnavailableWarning(
  { onRetry, state }: { onRetry: () => void; state: 'idle' | 'busy' | 'failed' | 'unassigned' },
) {
  return (
    <div role="status" data-testid="kyc-pending-unavailable"
      className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5">
      <AlertCircle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" aria-hidden />
      <p className="flex-1 text-xs font-semibold text-amber-800">
        {state === 'unassigned' ? PENDING_UNASSIGNED_MSG : PENDING_UNAVAILABLE_MSG}
      </p>
      {state !== 'unassigned' && (
        <Button variant="outline" size="sm" className="shrink-0 text-xs" onClick={onRetry}
          disabled={state === 'busy'} aria-busy={state === 'busy'}>
          {state === 'busy' ? 'Checking…' : 'Check again'}
        </Button>
      )}
    </div>
  );
}
