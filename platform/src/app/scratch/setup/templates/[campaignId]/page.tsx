'use client';

/**
 * /scratch/setup/templates/[campaignId] — campaign settings (WP-W1 / F4, D20, D23, M2/M2b, OQ-12):
 * outlet-page gradient + product label + T&C + payout promise; OTP template (required); WhatsApp templates (English,
 * link as plain text in the body — no URL button); the SMS link template with its DLT-registered link prefix.
 * Saves the WHOLE settings object; the server lists every problem.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import {
  SCRATCH_TEMPLATE_TOKENS,
  SCRATCH_WHATSAPP_KINDS,
  WHATSAPP_KIND_LABEL,
  problemsOf,
  scratchSetupApi,
  type ScratchCampaignDetail,
  type ScratchCampaignSettings,
  type ScratchWhatsappKind,
} from '@/lib/scratch/setup';
import { DEFAULT_GRADIENT, MIN_TEXT_CONTRAST, gradientReadability, gradientStyle, isHexColour } from '@/app/sc/[token]/theme';
import { CampaignTabs, ProblemList, SuccessNote } from '../../campaigns/_components/setup-ui';

type WaForm = Record<ScratchWhatsappKind, { templateName: string; vars: string }>;

interface FormState {
  /** The campaign had a saved gradient (else the outlet page uses the default and we only save one if changed). */
  gradientSaved: boolean;
  from: string;
  to: string;
  productLabel: string;
  termsUrl: string;
  payoutPromiseText: string;
  otpTemplateId: string;
  wa: WaForm;
  smsTemplateId: string;
  smsPrefix: string;
  smsVars: string;
}

function toForm(s: ScratchCampaignSettings): FormState {
  const wa = Object.fromEntries(
    SCRATCH_WHATSAPP_KINDS.map((k) => [k, { templateName: s.whatsapp?.[k]?.templateName ?? '', vars: (s.whatsapp?.[k]?.bodyVars ?? []).join(', ') }]),
  ) as WaForm;
  const saved = !!s.gradient && isHexColour(s.gradient.from) && isHexColour(s.gradient.to);
  return {
    // Same default the outlet page falls back to (theme.ts) — what you see here is what the outlet sees.
    gradientSaved: saved,
    from: saved ? s.gradient!.from : DEFAULT_GRADIENT.from,
    to: saved ? s.gradient!.to : DEFAULT_GRADIENT.to,
    productLabel: s.productLabel ?? '',
    termsUrl: s.termsUrl ?? '',
    payoutPromiseText: s.payoutPromiseText ?? '',
    otpTemplateId: s.otp?.msg91TemplateId ?? '',
    wa,
    smsTemplateId: s.sms?.link?.dltTemplateId ?? '',
    smsPrefix: s.sms?.link?.registeredUrlPrefix ?? '',
    smsVars: Object.entries(s.sms?.link?.vars ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(', '),
  };
}

const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

/** Builds the settings object — empty sections are left out (the server reports what switch-on still needs). */
function toSettings(f: FormState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Always saved — even the untouched default. Switch-on readiness requires a saved gradient
  // (campaign-settings.ts), so leaving the default out made "keep the default colours" impossible
  // to switch on (found in the 2026-12-01 staging walkthrough).
  out.gradient = { from: f.from, to: f.to };
  if (f.productLabel.trim()) out.productLabel = f.productLabel.trim();
  if (f.termsUrl.trim()) out.termsUrl = f.termsUrl.trim();
  if (f.payoutPromiseText.trim()) out.payoutPromiseText = f.payoutPromiseText.trim();
  if (f.otpTemplateId.trim()) out.otp = { msg91TemplateId: f.otpTemplateId.trim() };
  const wa: Record<string, unknown> = {};
  for (const k of SCRATCH_WHATSAPP_KINDS) {
    const t = f.wa[k];
    if (t.templateName.trim() || t.vars.trim()) wa[k] = { templateName: t.templateName.trim(), bodyVars: list(t.vars) };
  }
  if (Object.keys(wa).length) out.whatsapp = wa;
  if (f.smsTemplateId.trim() || f.smsPrefix.trim() || f.smsVars.trim()) {
    const vars: Record<string, string> = {};
    for (const pair of list(f.smsVars)) {
      const [k, v] = pair.split('=').map((x) => x.trim());
      vars[k ?? ''] = v ?? '';
    }
    out.sms = { link: { dltTemplateId: f.smsTemplateId.trim(), registeredUrlPrefix: f.smsPrefix.trim(), vars } };
  }
  return out;
}

/**
 * Plain-words fieldset titles. lib/scratch/setup.ts WHATSAPP_KIND_LABEL still carries the internal "(Phase 1b)" tag on
 * approved / credited — never shown to the admin.
 */
const TEMPLATE_KIND_LABEL: Partial<Record<ScratchWhatsappKind, string>> = {
  approved: 'Approved message (sent once head office approves the cards)',
  credited: 'Credited message (sent once the payment is made)',
};
const templateKindLabel = (k: ScratchWhatsappKind): string => TEMPLATE_KIND_LABEL[k] ?? WHATSAPP_KIND_LABEL[k].replace(/\s*\(Phase [^)]*\)\s*$/i, '');

export default function ScratchTemplatesPage() {
  const params = useParams<{ campaignId: string }>();
  const campaignId = String(params?.campaignId ?? '');
  const [detail, setDetail] = useState<ScratchCampaignDetail | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [loadError, setLoadError] = useState<string[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await scratchSetupApi.campaign(campaignId);
    if (r.ok) {
      setDetail(r.data);
      setForm(toForm(r.data.campaign.settings ?? {}));
      setLoadError([]);
    } else setLoadError(problemsOf(r));
  }, [campaignId]);

  useEffect(() => {
    if (campaignId) void load();
  }, [campaignId, load]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form) return;
    setBusy(true);
    setProblems([]);
    setNote(null);
    const r = await scratchSetupApi.updateCampaign(campaignId, { settings: toSettings(form) as ScratchCampaignSettings });
    setBusy(false);
    if (!r.ok) {
      setProblems(problemsOf(r));
      return;
    }
    setNote('Templates and look saved.');
    await load();
  }

  if (!campaignId) return null;
  const set = (patch: Partial<FormState>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const readability = gradientReadability(form);

  const setWa = (k: ScratchWhatsappKind, patch: Partial<WaForm[ScratchWhatsappKind]>) =>
    setForm((f) => (f ? { ...f, wa: { ...f.wa, [k]: { ...f.wa[k], ...patch } } } : f));

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <CampaignTabs campaignId={campaignId} active="templates" />
      <h1 className="text-xl font-semibold text-gray-900">Templates &amp; look{detail ? ` — ${detail.campaign.name}` : ''}</h1>
      <ProblemList title="Couldn't load this campaign" problems={loadError} />
      {!form || !detail ? (
        !loadError.length && (
          <div className="py-10 text-center">
            <Spinner />
          </div>
        )
      ) : (
        <form onSubmit={save} className="space-y-4" aria-label="Templates and look">
          <ProblemList title="Not saved" problems={problems} />
          <SuccessNote text={note} />

          <Card>
            <CardHeader>
              <CardTitle>Outlet page</CardTitle>
              <CardDescription>What the outlet sees when it opens its link.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-end gap-4">
                <label className="text-sm font-medium text-gray-700">
                  Gradient from <input aria-label="Gradient from" type="color" value={form.from} onChange={(e) => set({ from: e.target.value })} className="ml-2 h-9 w-14 align-middle" />
                </label>
                <label className="text-sm font-medium text-gray-700">
                  to <input aria-label="Gradient to" type="color" value={form.to} onChange={(e) => set({ to: e.target.value })} className="ml-2 h-9 w-14 align-middle" />
                </label>
                <div
                  data-testid="gradient-preview"
                  className={`flex h-10 flex-1 items-center justify-center rounded-lg text-sm font-semibold ${
                    readability.tone === 'light' ? 'text-white' : 'text-purple-900'
                  }`}
                  style={{ ...gradientStyle(form), minWidth: 120 }}
                >
                  Sample text
                </div>
                <Button type="button" variant="ghost" size="sm" onClick={() => set({ from: DEFAULT_GRADIENT.from, to: DEFAULT_GRADIENT.to })}>
                  Use the default colours
                </Button>
              </div>
              {readability.ratio < MIN_TEXT_CONTRAST && (
                <p role="alert" data-testid="gradient-contrast-warning" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
                  Text on the outlet page may be hard to read on these colours (contrast {readability.ratio.toFixed(1)} : 1, aim for{' '}
                  {MIN_TEXT_CONTRAST} : 1 or more). Pick two light colours or two dark colours.
                </p>
              )}
              <Input id="t-product" label="Product label" maxLength={60} value={form.productLabel} onChange={(e) => set({ productLabel: e.target.value })} />
              <Input id="t-terms" label="Terms & conditions link (https://…)" value={form.termsUrl} onChange={(e) => set({ termsUrl: e.target.value })} />
              <Input id="t-promise" label="Payout promise text" maxLength={300} value={form.payoutPromiseText} onChange={(e) => set({ payoutPromiseText: e.target.value })} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>OTP to the outlet (required)</CardTitle>
              <CardDescription>The platform&apos;s default OTP template is the login wording, so this campaign needs its own.</CardDescription>
            </CardHeader>
            <CardContent>
              <Input id="t-otp" label="MSG91 OTP template id" value={form.otpTemplateId} onChange={(e) => set({ otpTemplateId: e.target.value })} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>WhatsApp messages</CardTitle>
              <CardDescription>
                Register every template in English (en). Variables fill {'{{1}}, {{2}}, …'} in order, from:{' '}
                {SCRATCH_TEMPLATE_TOKENS.join(', ')}. The link goes in the message text (no button) — only the link messages may use
                &quot;link&quot;, and they must. &quot;totalAmount&quot; includes the ₹ sign (₹1,250.00); &quot;amountNumber&quot; is the
                same amount without it (1,250 or 1,250.50) — use it when the template already has ₹ before the variable. Neither
                may be in the link messages (the amount stays secret until the outlet scratches).
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {SCRATCH_WHATSAPP_KINDS.map((k) => (
                <fieldset key={k} className="grid gap-3 rounded-lg border border-gray-200 p-3 sm:grid-cols-2">
                  <legend className="px-1 text-sm font-medium text-gray-700">{templateKindLabel(k)}</legend>
                  <Input id={`wa-${k}-name`} label="Template name" value={form.wa[k].templateName} onChange={(e) => setWa(k, { templateName: e.target.value })} />
                  <Input id={`wa-${k}-vars`} label="Variables, in order (comma separated)" value={form.wa[k].vars} onChange={(e) => setWa(k, { vars: e.target.value })} />
                </fieldset>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>SMS link message (DLT)</CardTitle>
              <CardDescription>
                The link prefix must be the one registered on DLT for this environment. Links here will start with{' '}
                <code className="rounded bg-gray-100 px-1">{detail.readiness.linkPrefix}</code>.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Input id="sms-id" label="MSG91 SMS template id" value={form.smsTemplateId} onChange={(e) => set({ smsTemplateId: e.target.value })} />
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex-1">
                  <Input id="sms-prefix" label="DLT-registered link prefix" value={form.smsPrefix} onChange={(e) => set({ smsPrefix: e.target.value })} />
                </div>
                <Button type="button" variant="outline" size="sm" onClick={() => set({ smsPrefix: detail.readiness.linkPrefix })}>
                  Use this environment&apos;s prefix
                </Button>
              </div>
              <Input
                id="sms-vars"
                label="Variables (DLT name=value, comma separated, e.g. var1=outletName, var2=link)"
                value={form.smsVars}
                onChange={(e) => set({ smsVars: e.target.value })}
              />
            </CardContent>
          </Card>

          <Button type="submit" variant="primary" loading={busy} disabled={busy}>
            Save templates &amp; look
          </Button>
        </form>
      )}
    </div>
  );
}

