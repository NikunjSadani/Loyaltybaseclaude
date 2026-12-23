'use client';

/**
 * Gifsy console → Clients → <client> → Outlet types → (card) → "KYC policy".
 * Sub-Stockist KYC (platform/docs/plans/SUBSTOCKIST-KYC.md §2): the per (client × outlet type) policy switch and the
 * approver declaration template. GIFSY_ADMIN only — the API refuses anyone else (403); this UI disables the controls
 * for non-owners with a reason so a GIFSY_STAFF never meets a surprise error.
 */

import { useEffect, useState } from 'react';
import { AlertCircle, Loader2, ShieldCheck } from 'lucide-react';
import {
  DECLARATION_PLACEHOLDER_HELP,
  DECLARATION_TEMPLATE_MAX,
  SUBSTOCKIST_POLICY,
  renderDeclarationPreview,
  unknownPlaceholders,
  type KycPolicy,
} from '@/lib/substockist-kyc';

export interface KycPolicyState {
  kycPolicy: KycPolicy;
  approverDeclarationTemplate: string | null;
  /** From the API (static list); falls back to the local copy. */
  placeholders?: string[];
}

interface Props {
  clientId: string;
  outletTypeCode: string;
  value: KycPolicyState;
  isOwner: boolean;
  onSaved: (next: KycPolicyState) => void;
}

async function putConfig(clientId: string, code: string, body: Record<string, unknown>) {
  const res = await fetch(`/api/gifsy/clients/${clientId}/outlet-type-configs/${code}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof json?.error === 'string' && json.error ? json.error : `Save failed (HTTP ${res.status})`;
    throw new Error(msg);
  }
  return json;
}

export function OutletKycPolicyEditor({ clientId, outletTypeCode, value, isOwner, onSaved }: Props) {
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [draft, setDraft] = useState(value.approverDeclarationTemplate ?? '');
  const [tplBusy, setTplBusy] = useState(false);
  const [tplError, setTplError] = useState<string | null>(null);
  const [tplSaved, setTplSaved] = useState(false);

  // Re-sync the draft when the stored value changes from outside (API load).
  useEffect(() => {
    setDraft(value.approverDeclarationTemplate ?? '');
  }, [value.approverDeclarationTemplate]);

  const allowed = value.placeholders?.length ? value.placeholders : DECLARATION_PLACEHOLDER_HELP.map((p) => p.name);
  const stored = value.approverDeclarationTemplate ?? '';
  const dirty = draft !== stored;
  const unknown = unknownPlaceholders(draft, allowed);
  const tooLong = draft.length > DECLARATION_TEMPLATE_MAX;
  const isSS = value.kycPolicy === SUBSTOCKIST_POLICY;
  const disabled = !isOwner;

  async function changePolicy(next: KycPolicy) {
    if (disabled || policyBusy || next === value.kycPolicy) return;
    setPolicyBusy(true);
    setPolicyError(null);
    try {
      const row = await putConfig(clientId, outletTypeCode, { kycPolicy: next });
      onSaved({
        ...value,
        kycPolicy: (row?.kycPolicy as KycPolicy) ?? next,
        approverDeclarationTemplate: row?.approverDeclarationTemplate ?? value.approverDeclarationTemplate,
      });
    } catch (e) {
      setPolicyError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setPolicyBusy(false);
    }
  }

  async function saveTemplate() {
    if (disabled || tplBusy || !dirty) return;
    setTplBusy(true);
    setTplError(null);
    setTplSaved(false);
    try {
      const row = await putConfig(clientId, outletTypeCode, {
        approverDeclarationTemplate: draft.trim() === '' ? null : draft,
      });
      const saved = (row?.approverDeclarationTemplate as string | null | undefined) ?? null;
      onSaved({ ...value, approverDeclarationTemplate: saved });
      setDraft(saved ?? '');
      setTplSaved(true);
    } catch (e) {
      setTplError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setTplBusy(false);
    }
  }

  const sample = Object.fromEntries(DECLARATION_PLACEHOLDER_HELP.map((p) => [p.name, p.sample]));

  return (
    <div className="space-y-3" data-testid={`kyc-policy-${outletTypeCode}`}>
      <div className="flex items-center gap-2">
        <ShieldCheck className="w-3.5 h-3.5 text-white/50" />
        <p className="text-xs text-white/50 font-medium">KYC policy</p>
        {policyBusy && <Loader2 className="w-3 h-3 text-white/30 animate-spin" />}
      </div>

      {!isOwner && (
        <p className="text-[11px] text-white/40" data-testid="kyc-policy-owner-only">
          Only a Gifsy Admin can change the KYC policy or the declaration text.
        </p>
      )}

      <div>
        <label htmlFor={`kyc-policy-select-${outletTypeCode}`} className="block text-xs text-white/50 mb-1.5">
          KYC policy for this outlet type
        </label>
        <select
          id={`kyc-policy-select-${outletTypeCode}`}
          aria-label="KYC policy"
          value={value.kycPolicy}
          disabled={disabled || policyBusy}
          onChange={(e) => changePolicy(e.target.value as KycPolicy)}
          className="w-full max-w-sm bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-white/30 disabled:opacity-50"
        >
          <option value="STANDARD">Standard</option>
          <option value={SUBSTOCKIST_POLICY}>Sub-Stockist (with approver declaration)</option>
        </select>
        <p className="text-[10px] text-white/30 mt-1 max-w-xl">
          Sub-Stockist: only an XSR or SO can submit; PAN required, GSTIN optional; GST certificate needed when a GSTIN
          is given, else a PAN card. The manager who sends the KYC to Gifsy must read and sign the declaration below and
          verify an OTP. KYCs already submitted keep the policy they were submitted under.
        </p>
        {policyError && (
          <p role="alert" className="flex items-center gap-1.5 text-xs text-red-400 mt-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            {policyError}
          </p>
        )}
      </div>

      {(isSS || stored) && (
        <div className="space-y-2">
          <label htmlFor={`kyc-decl-${outletTypeCode}`} className="block text-xs text-white/50">
            Approver declaration text
          </label>
          {isSS && !stored && (
            <p className="text-[11px] text-amber-400" data-testid="kyc-decl-not-set">
              Not set yet. KYCs can be submitted, but managers can’t approve them until this text is saved.
            </p>
          )}
          <textarea
            id={`kyc-decl-${outletTypeCode}`}
            aria-label="Approver declaration text"
            value={draft}
            disabled={disabled || tplBusy}
            onChange={(e) => {
              setDraft(e.target.value);
              setTplSaved(false);
              setTplError(null);
            }}
            rows={8}
            placeholder="I, {approverName} ({approverRole}, {approverEmployeeCode}), declare that I have verified {outletName} ({outletCode}) …"
            className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder:text-white/20 focus:outline-none focus:border-white/30 disabled:opacity-50 font-mono"
          />
          <div className="flex items-center justify-between text-[10px] text-white/30">
            <span className={tooLong ? 'text-red-400' : ''}>
              {draft.length} / {DECLARATION_TEMPLATE_MAX} characters
            </span>
            {unknown.length > 0 && (
              <span className="text-amber-400" data-testid="kyc-decl-unknown">
                Unknown placeholder(s): {unknown.map((u) => `{${u}}`).join(', ')}
              </span>
            )}
          </div>

          <details className="rounded-lg border border-white/10 bg-white/5 px-3 py-2" open>
            <summary className="text-xs text-white/60 cursor-pointer">Placeholders you can use</summary>
            <ul className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-1" data-testid="kyc-decl-cheatsheet">
              {DECLARATION_PLACEHOLDER_HELP.filter((p) => allowed.includes(p.name)).map((p) => (
                <li key={p.name} className="text-[11px] text-white/60">
                  <code className="text-white/80">{`{${p.name}}`}</code> — {p.meaning}
                </li>
              ))}
            </ul>
          </details>

          {draft.trim() !== '' && (
            <div className="rounded-lg border border-white/10 bg-black/20 px-3 py-2">
              <p className="text-[10px] uppercase tracking-wide text-white/30 mb-1">Preview (sample values)</p>
              <p className="text-xs text-white/80 whitespace-pre-wrap" data-testid="kyc-decl-preview">
                {renderDeclarationPreview(draft, sample)}
              </p>
            </div>
          )}

          {tplError && (
            <p role="alert" className="flex items-start gap-1.5 text-xs text-red-400">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              {tplError}
            </p>
          )}
          {tplSaved && !dirty && <p className="text-xs text-emerald-400">Declaration text saved.</p>}

          {isOwner && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={saveTemplate}
                disabled={!dirty || tplBusy}
                className="px-3 py-1.5 text-xs rounded-lg bg-[var(--brand-primary)] text-white disabled:opacity-40"
              >
                {tplBusy ? 'Saving…' : 'Save declaration text'}
              </button>
              {dirty && (
                <button
                  type="button"
                  onClick={() => {
                    setDraft(stored);
                    setTplError(null);
                  }}
                  disabled={tplBusy}
                  className="px-3 py-1.5 text-xs rounded-lg border border-white/10 text-white/60"
                >
                  Discard changes
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
