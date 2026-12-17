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
  return `This outlet's KYC is already submitted and waiting for approval by ${awaitingLabel(p)}${submitted}.`;
}

/** Full-page panel used by /sales/kyc/new in place of the wizard. */
export function PendingKycPanel({ outletName, outletCode, pending }: { outletName: string; outletCode?: string; pending: PendingKyc }) {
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

/** The pending-KYC read failed server-side → BLOCK with Retry (never let the rep fill a form the server may refuse). */
export function PendingKycUnavailablePanel({ onRetry, busy, failed }: { onRetry: () => void; busy: boolean; failed: boolean }) {
  return (
    <div role="alert" data-testid="kyc-pending-unavailable"
      className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5">
      <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" aria-hidden />
      <p className="flex-1 text-xs font-semibold text-red-700">
        {failed
          ? "Still couldn't check — check your connection and try again."
          : "Couldn't check whether this outlet's KYC is already waiting for approval — check your connection and tap Retry."}
      </p>
      <Button variant="outline" size="sm" className="shrink-0 text-xs" onClick={onRetry} disabled={busy} aria-busy={busy}>
        {busy ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  );
}
