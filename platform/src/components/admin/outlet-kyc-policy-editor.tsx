'use client';

/**
 * Gifsy console → Clients → <client> → Outlet types → (card) → "KYC policy".
 * Sub-Stockist KYC (platform/docs/plans/SUBSTOCKIST-KYC.md §2): the per (client × outlet type) policy switch.
 * GIFSY_ADMIN only — the API refuses anyone else (403); this UI disables the selector for non-owners with the reason
 * so a GIFSY_STAFF never meets a surprise error.
 */

import { useState } from 'react';
import { AlertCircle, Loader2, ShieldCheck } from 'lucide-react';
import { SUBSTOCKIST_POLICY, type KycPolicy } from '@/lib/substockist-kyc';

interface Props {
  clientId: string;
  outletTypeCode: string;
  value: KycPolicy;
  isOwner: boolean;
  onSaved: (next: KycPolicy) => void;
}

export function OutletKycPolicyEditor({ clientId, outletTypeCode, value, isOwner, onSaved }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function changePolicy(next: KycPolicy) {
    if (!isOwner || busy || next === value) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/gifsy/clients/${clientId}/outlet-type-configs/${outletTypeCode}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kycPolicy: next }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof json?.error === 'string' && json.error ? json.error : `Save failed (HTTP ${res.status})`);
        return;
      }
      const saved = json?.data?.kycPolicy ?? json?.kycPolicy;
      onSaved(saved === SUBSTOCKIST_POLICY || saved === 'STANDARD' ? saved : next);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error while saving');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2" data-testid={`kyc-policy-${outletTypeCode}`}>
      <div className="flex items-center gap-2">
        <ShieldCheck className="w-3.5 h-3.5 text-white/50" />
        <label htmlFor={`kyc-policy-select-${outletTypeCode}`} className="text-xs text-white/50 font-medium">KYC policy</label>
        {busy && <Loader2 className="w-3 h-3 text-white/30 animate-spin" />}
      </div>
      <select
        id={`kyc-policy-select-${outletTypeCode}`}
        aria-label="KYC policy"
        value={value}
        disabled={!isOwner || busy}
        onChange={(e) => changePolicy(e.target.value as KycPolicy)}
        className="w-full max-w-sm bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-white/30 disabled:opacity-50"
      >
        <option value="STANDARD">Standard</option>
        <option value={SUBSTOCKIST_POLICY}>Sub-Stockist</option>
      </select>
      <p className="text-[10px] text-white/30 max-w-xl">
        Sub-Stockist: only an XSR or SO can submit; no SO Declaration; PAN required, GSTIN optional; a GST certificate
        when a GSTIN is given, else a PAN card. Approval follows the normal chain. KYCs already submitted keep the policy
        they were submitted under.
      </p>
      {!isOwner && (
        <p className="text-[11px] text-white/40" data-testid="kyc-policy-owner-only">
          Only a Gifsy Admin can change the KYC policy.
        </p>
      )}
      {error && (
        <p role="alert" className="flex items-center gap-1.5 text-xs text-red-400">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          {error}
        </p>
      )}
    </div>
  );
}
