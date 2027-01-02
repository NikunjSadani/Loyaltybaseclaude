'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, Check, AlertCircle, Building2 } from 'lucide-react';
import { validateNewClientSlug, validateTenantDomain, normalizeTenantDomain } from '@/lib/platform/platform-admin';
import type { FeatureKey } from '@/lib/platform/client-config';
import {
  BEHAVIOUR_FLAG_META, BEHAVIOUR_FLAG_KEYS, BEHAVIOUR_FLAG_DEFAULTS, behaviourFlagCreatePayload, type BehaviourFlagKey,
} from '@/lib/platform/behaviour-flags';
import { getToken } from '@/lib/auth-client';
import { BehaviourFlagConfirm } from '@/components/operator/behaviour-flag-confirm';

// ─────────────────────────────────────────────────────────────────────────────
// Step types
// ─────────────────────────────────────────────────────────────────────────────

type Step = 'identity' | 'branding' | 'features' | 'review';

interface OnboardingForm {
  // Identity
  slug: string;
  internalName: string;
  status: 'ACTIVE' | 'ONBOARDING' | 'INACTIVE';
  // Optional ADDITIONAL branded domain (the canonical <slug>.gifsy.in is always
  // seeded by the backend). Blank = only the canonical domain is provisioned.
  brandedDomain: string;

  // Branding
  displayName: string;
  primaryColor: string;
  supportEmail: string;
  supportPhone: string;
  invoicePrefix: string;

  // Features
  features: Record<FeatureKey, boolean>;
  // Runtime behaviour flags (not modules) — all OFF by default; only the ones switched ON are sent.
  behaviourFlags: Record<BehaviourFlagKey, boolean>;
}

const DEFAULT_FEATURES: Record<FeatureKey, boolean> = {
  visibilityInvoiceModule: true,
  kycApprovalFlow:         true,
  campaignEnrollmentForm:  true,
  salesTeamApp:            true,
  walletModule:            true,
  referralModule:          false,
  selfEnrollmentAllowed:   true,
  nonKycOutletCampaigns:   false,
  multiLevelApproval:      true,
  rbacEnforcement:         false,
  hubbleVoucherEnabled:    false,
  rlpBscView:              false,
  catalogueMrpSlash:       false,
  partnerDashboardV2:      false,
  captureBankAtRedemption: false,
  offerTiles:              false,
  salesImport:             false,
  wholesalerPayoutInclActivation: false,
  helpVideos:              false,
  scratchCards:            false,
  scratchOnly:             false,
  // Scratch sub-switch — set on the client page once the scratch module is on (not offered at creation).
  scratchHideTier:         false,
  scratchOutletMapping:    false,
  scratchOneRedemptionPerOutlet: false,
  scratchFreeOutletName: false,
  spinWheel: false,
  spinOnly: false,
};

/** Scratch sub-switches are set on the client page (shown only while the scratch module is on) — not at creation. */
type CreateFeatureKey = Exclude<FeatureKey, 'scratchHideTier' | 'scratchOutletMapping' | 'scratchOneRedemptionPerOutlet' | 'scratchFreeOutletName'>;

const FEATURE_META: Record<CreateFeatureKey, { label: string; description: string }> = {
  visibilityInvoiceModule:  { label: 'Invoice Module',       description: 'GST invoice generation and download for partners' },
  kycApprovalFlow:          { label: 'KYC Approval Flow',    description: 'Multi-level KYC verification workflow for outlets' },
  campaignEnrollmentForm:   { label: 'Enrollment Forms',     description: 'Open / mixed campaigns with custom enrollment forms' },
  salesTeamApp:             { label: 'Sales Team App',       description: 'Mobile app access for sales officers' },
  walletModule:             { label: 'Wallet Module',        description: 'Points wallet, redemption & payout' },
  referralModule:           { label: 'Referral Module',      description: 'Outlet-referral rewards and tracking' },
  selfEnrollmentAllowed:    { label: 'Self-Enrollment',      description: 'Partners can self-accept schemes' },
  nonKycOutletCampaigns:    { label: 'Non-KYC Campaigns',   description: 'Campaigns can target non-KYC outlets' },
  multiLevelApproval:       { label: 'Multi-Level Approval', description: 'Require two or more approval levels' },
  rbacEnforcement:          { label: 'RBAC Enforcement',     description: 'Enforce permission checks on admin routes (requires RBAC_ENFORCEMENT env=true)' },
  hubbleVoucherEnabled:     { label: 'Hubble Voucher Auto-Issue', description: 'Auto-issue Amazon Pay vouchers on GIFT_CARD redemptions (needs Hubble setup). Leave OFF unless integrated.' },
  rlpBscView:               { label: 'RLP/BSC Sales Toggle', description: 'Show the RLP/BSC outlet-type toggle on the sales-team dashboard. Button labels come from the outlet-type display names.' },
  catalogueMrpSlash:        { label: 'Catalogue MRP Slash', description: "Show each item's MRP (converted to points at the tenant's rate) as a struck-through list price above the redeem points. Only appears where an MRP is set and is above the redeem price." },
  partnerDashboardV2:       { label: 'Partner Dashboard V2 (Trade)', description: "Bajaj trade partner dashboard: hides the trend chart, enlarges the points balance + Redeem, shows a 'to go' banner in the hero, and adds a this-month-vs-last-month primary-KPI card." },
  captureBankAtRedemption:  { label: 'Capture bank/UPI at redemption', description: 'Let a wholesaler with no beneficiary on file add bank/UPI in-flow at Redeem → Cash (same form/rules as KYC). Captured details stay hidden from Store Information until a payout on them completes.' },
  offerTiles:               { label: "This month's offers", description: "Turns on the whole offers feature: the This Month's Offers admin page and the offer tiles on the partner dashboard. When off, partners see no offers section." },
  salesImport:              { label: 'Sales Import (DMS file)', description: "Upload the distributor invoice-line file to compute importer-owned KPI achievements per month. Leave OFF unless the tenant's column mapping and KPIs are configured." },
  wholesalerPayoutInclActivation: { label: 'Wallet: "Incl. Activation" (wholesalers)', description: 'Show a small "Incl. Activation" line under "Lifetime Payout" on a wholesaler\'s wallet card. Display only; retailers never see it.' },
  helpVideos:               { label: 'Help & videos', description: 'Show a "Help & videos" entry on the sales and partner Profile: short how-to videos with numbered steps. Manage the guides from the Help & videos link at the top of the client page. When off, no entry is shown and the help endpoints refuse.' },
  scratchCards:             { label: 'Scratch cards module', description: 'Turns on the scratch-card module for this client: staff scratch-card pages and the outlet scratch links. When off, the scratch pages are not available and outlet links stop working.' },
  scratchOnly:              { label: 'Scratch-only client', description: 'Staff can use only scratch cards; every other screen and API is blocked (Gifsy is never blocked). Needs the Scratch cards module ON as well.' },
  spinWheel:                { label: 'Spin the Wheel module', description: 'Turns on Spin the Wheel for this client: the staff wheel pages, the partner app page and the campaign links. When off, none of them work.' },
  spinOnly:                 { label: 'Wheel-only client', description: 'Staff can use only Spin the Wheel; every other screen and API is blocked (Gifsy is never blocked). Needs the Spin the Wheel module ON, and Scratch cards and Scratch-only OFF.' },
};

const STEPS: { key: Step; label: string }[] = [
  { key: 'identity', label: 'Identity' },
  { key: 'branding', label: 'Branding' },
  { key: 'features', label: 'Features' },
  { key: 'review',   label: 'Review' },
];

const INPUT_CLS =
  'w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder:text-white/30 focus:outline-none focus:border-white/30';

// ─────────────────────────────────────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────────────────────────────────────

export default function OnboardClientPage() {
  const [step, setStep] = useState<Step>('identity');
  const [submitted, setSubmitted] = useState(false);

  const [form, setForm] = useState<OnboardingForm>({
    slug:          '',
    internalName:  '',
    status:        'ONBOARDING',
    brandedDomain: '',
    displayName:   '',
    primaryColor:  '#2563eb',
    supportEmail:  '',
    supportPhone:  '',
    invoicePrefix: 'TGSL-',
    features:      { ...DEFAULT_FEATURES },
    // requireLocation starts ON (owner 2026-11-21: default ON for every new client) — from the shared meta.
    behaviourFlags: { ...BEHAVIOUR_FLAG_DEFAULTS },
  });

  const [slugErrors, setSlugErrors] = useState<string[]>([]);
  const [domainError, setDomainError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Existing tenant slugs from the DB — the authoritative uniqueness source for
  // step-1 validation (NOT the code registry, whose entries are onboardable
  // templates). The backend create 409 is the final guard; if this fetch fails we
  // degrade to format-only checks and rely on that 409.
  const [existingSlugs, setExistingSlugs] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    fetch('/api/gifsy/clients', { headers: { Authorization: `Bearer ${getToken() ?? ''}` } })
      .then((r) => r.json())
      .then((j: { success?: boolean; data?: { clients?: { slug: string }[] } }) => {
        if (alive && j?.success) {
          setExistingSlugs((j.data?.clients ?? []).map((c) => c.slug));
        }
      })
      .catch(() => {
        /* degrade gracefully: the backend create 409 remains authoritative */
      });
    return () => {
      alive = false;
    };
  }, []);

  const updateForm = (patch: Partial<OnboardingForm>) =>
    setForm((p) => ({ ...p, ...patch }));

  const currentStepIndex = STEPS.findIndex((s) => s.key === step);

  const goNext = () => {
    if (step === 'identity') {
      const errs = validateNewClientSlug(form.slug, existingSlugs);
      setSlugErrors(errs);
      // Branded domain is OPTIONAL — only validate when the operator typed one.
      const domErr = form.brandedDomain.trim()
        ? validateTenantDomain(form.brandedDomain)
        : null;
      setDomainError(domErr);
      if (errs.length > 0 || domErr) return;
    }
    const nextIndex = currentStepIndex + 1;
    if (nextIndex < STEPS.length) setStep(STEPS[nextIndex].key);
  };

  const goBack = () => {
    const prevIndex = currentStepIndex - 1;
    if (prevIndex >= 0) setStep(STEPS[prevIndex].key);
  };

  const submit = async () => {
    setSubmitError(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/gifsy/clients', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getToken() ?? ''}`,
        },
        body: JSON.stringify({
          slug: form.slug,
          internalName: form.internalName,
          status: form.status,
          displayName: form.displayName,
          primaryColor: form.primaryColor,
          supportEmail: form.supportEmail,
          supportPhone: form.supportPhone,
          invoicePrefix: form.invoicePrefix,
          // Behaviour flags ride the same features blob, but ONLY deviations from their defaults are added
          // (default-OFF switched ON → true; default-ON requireLocation switched OFF → explicit false) —
          // an untouched wizard sends exactly the module set it always did.
          features: {
            ...form.features,
            ...behaviourFlagCreatePayload(form.behaviourFlags),
          },
          // Only the ADDITIONAL branded domain — the backend always seeds the
          // canonical <slug>.gifsy.in on create. Omit the key when none entered.
          ...(form.brandedDomain.trim()
            ? { domains: [normalizeTenantDomain(form.brandedDomain)] }
            : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setSubmitError(json?.error ?? json?.message ?? 'Failed to create client.');
        return;
      }
      setSubmitted(true);
    } catch {
      setSubmitError('Network error — please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  if (submitted) {
    return <SuccessScreen form={form} />;
  }

  return (
    <div className="space-y-6 max-w-2xl">
      {/* Breadcrumb */}
      <div>
        <Link
          href="/gifsy/clients"
          className="inline-flex items-center gap-1 text-xs text-white/40 hover:text-white/70 transition-colors mb-3"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Clients
        </Link>
        <h1 className="text-xl font-bold text-white">Onboard New Client</h1>
        <p className="text-sm text-white/50 mt-0.5">Configure a new tenant on the Gifsy Loyalty Platform.</p>
      </div>

      {/* Progress stepper */}
      <div className="flex items-center gap-0">
        {STEPS.map((s, idx) => {
          const done    = idx < currentStepIndex;
          const current = s.key === step;
          return (
            <div key={s.key} className="flex items-center">
              <div className="flex flex-col items-center">
                <div className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-colors ${
                  done    ? 'bg-[var(--brand-primary)] text-white'
                  : current ? 'bg-white/20 text-white ring-2 ring-[var(--brand-primary)]'
                  : 'bg-white/10 text-white/30'
                }`}>
                  {done ? <Check className="w-3.5 h-3.5" /> : idx + 1}
                </div>
                <span className={`text-xs mt-1 ${current ? 'text-white' : done ? 'text-white/60' : 'text-white/30'}`}>
                  {s.label}
                </span>
              </div>
              {idx < STEPS.length - 1 && (
                <div className={`w-16 h-px mx-2 mb-5 ${idx < currentStepIndex ? 'bg-[var(--brand-primary)]/60' : 'bg-white/10'}`} />
              )}
            </div>
          );
        })}
      </div>

      {/* Step panel */}
      <div className="border border-white/10 rounded-xl p-6">
        {step === 'identity' && (
          <IdentityStep form={form} onChange={updateForm} errors={slugErrors} domainError={domainError} />
        )}
        {step === 'branding' && (
          <BrandingStep form={form} onChange={updateForm} />
        )}
        {step === 'features' && (
          <FeaturesStep form={form} onChange={updateForm} />
        )}
        {step === 'review' && (
          <ReviewStep form={form} />
        )}
      </div>

      {/* Navigation */}
      {submitError && (
        <div className="flex items-center gap-2 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-300 text-sm">
          <AlertCircle className="w-4 h-4 shrink-0" />
          {submitError}
        </div>
      )}
      <div className="flex items-center justify-between">
        <button
          onClick={goBack}
          disabled={currentStepIndex === 0 || submitting}
          className="flex items-center gap-1.5 px-3 py-2 text-sm text-white/50 hover:text-white disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />Back
        </button>
        {step === 'review' ? (
          <button
            onClick={submit}
            disabled={submitting}
            className="flex items-center gap-1.5 px-5 py-2 bg-[var(--brand-primary)] text-white text-sm font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {submitting ? (
              <>
                <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                </svg>
                Saving…
              </>
            ) : (
              <><Check className="w-4 h-4" />Onboard Client</>
            )}
          </button>
        ) : (
          <button
            onClick={goNext}
            className="flex items-center gap-1.5 px-4 py-2 bg-white/10 border border-white/20 text-white text-sm font-medium rounded-lg hover:bg-white/15 transition-colors"
          >
            Next
            <ArrowRight className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step: Identity
// ─────────────────────────────────────────────────────────────────────────────

function IdentityStep({
  form, onChange, errors, domainError,
}: {
  form: OnboardingForm;
  onChange: (p: Partial<OnboardingForm>) => void;
  errors: string[];
  domainError: string | null;
}) {
  return (
    <div className="space-y-4">
      <StepHeader title="Client Identity" description="Basic identifiers for the new client tenant." />

      <Field label="Slug" hint="Lowercase, alphanumeric, hyphens only. Drives the auto-provisioned subdomain (e.g. clientb.gifsy.in).">
        <input
          value={form.slug}
          onChange={(e) => onChange({ slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })}
          placeholder="e.g. reliance-retail"
          className={INPUT_CLS}
        />
        {errors.map((e, i) => (
          <p key={i} className="flex items-center gap-1 text-xs text-red-400 mt-1">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />{e}
          </p>
        ))}
        {form.slug && errors.length === 0 && (
          <p className="text-xs text-green-400 mt-1 flex items-center gap-1">
            <Check className="w-3.5 h-3.5" />
            Auto-provisioned domain: <span className="font-mono">{form.slug}.gifsy.in</span>
          </p>
        )}
      </Field>

      <Field
        label="Branded domain (optional)"
        hint="An ADDITIONAL customer-facing host on top of the auto-provisioned one. Must be a *.gifsy.in subdomain (e.g. deoleoloyalty.gifsy.in). Leave blank to use only the slug domain."
      >
        <input
          value={form.brandedDomain}
          onChange={(e) => onChange({ brandedDomain: e.target.value.toLowerCase().replace(/[^a-z0-9.-]/g, '') })}
          placeholder="e.g. relianceloyalty.gifsy.in"
          className={INPUT_CLS + ' font-mono'}
        />
        {domainError && (
          <p className="flex items-center gap-1 text-xs text-red-400 mt-1">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />{domainError}
          </p>
        )}
        {form.brandedDomain.trim() && !domainError && (
          <p className="text-xs text-green-400 mt-1 flex items-center gap-1">
            <Check className="w-3.5 h-3.5" />
            Branded domain: <span className="font-mono">{form.brandedDomain.trim().toLowerCase()}</span>
          </p>
        )}
      </Field>

      <Field label="Internal name" hint="How this client appears in Gifsy super-admin.">
        <input
          value={form.internalName}
          onChange={(e) => onChange({ internalName: e.target.value })}
          placeholder="e.g. Reliance Retail Ltd."
          className={INPUT_CLS}
        />
      </Field>

      <Field label="Initial status">
        <select
          value={form.status}
          onChange={(e) => onChange({ status: e.target.value as OnboardingForm['status'] })}
          className={INPUT_CLS}
        >
          <option value="ONBOARDING">Onboarding</option>
          <option value="ACTIVE">Active</option>
          <option value="INACTIVE">Inactive</option>
        </select>
      </Field>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step: Branding
// ─────────────────────────────────────────────────────────────────────────────

function BrandingStep({
  form, onChange,
}: {
  form: OnboardingForm;
  onChange: (p: Partial<OnboardingForm>) => void;
}) {
  return (
    <div className="space-y-4">
      <StepHeader title="Branding" description="Partner-facing name and visual identity." />

      <Field label="Display name" hint="What retailers see in the partner app header.">
        <input
          value={form.displayName}
          onChange={(e) => onChange({ displayName: e.target.value })}
          placeholder="e.g. Reliance Loyalty"
          className={INPUT_CLS}
        />
      </Field>

      <Field label="Primary colour">
        <div className="flex items-center gap-2">
          <input
            type="color"
            value={form.primaryColor}
            onChange={(e) => onChange({ primaryColor: e.target.value })}
            className="w-9 h-9 rounded-lg border border-white/20 bg-transparent cursor-pointer p-0.5"
          />
          <input
            value={form.primaryColor}
            onChange={(e) => onChange({ primaryColor: e.target.value })}
            placeholder="#2563eb"
            className={INPUT_CLS + ' flex-1 font-mono'}
          />
          <div className="w-9 h-9 rounded-lg shrink-0" style={{ backgroundColor: form.primaryColor }} />
        </div>
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Support email">
          <input
            value={form.supportEmail}
            onChange={(e) => onChange({ supportEmail: e.target.value })}
            placeholder={`support@${form.slug || 'client'}.gifsy.in`}
            className={INPUT_CLS}
          />
        </Field>
        <Field label="Support phone">
          <input
            value={form.supportPhone}
            onChange={(e) => onChange({ supportPhone: e.target.value })}
            placeholder="+91-1800-XXX-XXXX"
            className={INPUT_CLS}
          />
        </Field>
      </div>

      <Field label="Invoice prefix" hint="Prepended to every invoice number (e.g. TGSL-REL-0001).">
        <input
          value={form.invoicePrefix}
          onChange={(e) => onChange({ invoicePrefix: e.target.value.toUpperCase() })}
          placeholder="TGSL-XXX"
          className={INPUT_CLS + ' font-mono'}
        />
      </Field>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step: Features
// ─────────────────────────────────────────────────────────────────────────────

function FeaturesStep({
  form, onChange,
}: {
  form: OnboardingForm;
  onChange: (p: Partial<OnboardingForm>) => void;
}) {
  const toggle = (key: FeatureKey, value: boolean) =>
    onChange({ features: { ...form.features, [key]: value } });

  // A behaviour flag with `confirmOn` meta (allowPayoutWithoutPan, gifsyRejectFastTrack) asks before switching ON — the
  // same dialog as the client page. Switching OFF never asks.
  const [confirmKey, setConfirmKey] = useState<BehaviourFlagKey | null>(null);
  const [confirmNext, setConfirmNext] = useState(true);
  const setFlag = (key: BehaviourFlagKey, value: boolean) =>
    onChange({ behaviourFlags: { ...form.behaviourFlags, [key]: value } });
  // confirmOn asks before switching ON; confirmOff (requireLocation — default-ON compliance control) before OFF.
  const flipFlag = (key: BehaviourFlagKey) => {
    const next = !form.behaviourFlags[key];
    const meta = BEHAVIOUR_FLAG_META[key];
    if (next ? meta.confirmOn : meta.confirmOff) {
      setConfirmNext(next);
      setConfirmKey(key);
      return;
    }
    setFlag(key, next);
  };

  const enabledCount = Object.values(form.features).filter(Boolean).length;

  return (
    <div className="space-y-4">
      <StepHeader
        title="Feature Flags"
        description={`Choose which modules this client has access to. ${enabledCount}/${Object.keys(FEATURE_META).length} enabled.`}
      />
      <div className="space-y-2">
        {(Object.keys(FEATURE_META) as CreateFeatureKey[]).map((key) => {
          const on   = form.features[key];
          const meta = FEATURE_META[key];
          return (
            <div
              key={key}
              className={`flex items-center gap-4 px-4 py-3 rounded-xl border transition-colors cursor-pointer ${
                on ? 'bg-white/5 border-white/15' : 'bg-transparent border-white/5 hover:border-white/10'
              }`}
              onClick={() => toggle(key, !on)}
            >
              <div className="flex-1 min-w-0">
                <p className={`text-sm font-medium ${on ? 'text-white' : 'text-white/50'}`}>{meta.label}</p>
                <p className="text-xs text-white/30 mt-0.5">{meta.description}</p>
              </div>
              <Toggle enabled={on} />
            </div>
          );
        })}
      </div>

      <div className="pt-2">
        <p className="text-sm font-semibold text-white">Behaviour flags</p>
        <p className="text-xs text-white/40 mt-0.5 mb-2">
          These change how an existing flow behaves (they are not modules). OFF unless switched on — except
          &ldquo;Require location&rdquo;, which is ON unless switched off.
        </p>
        <div className="space-y-2">
          {BEHAVIOUR_FLAG_KEYS.map((key) => {
            const on   = form.behaviourFlags[key];
            const meta = BEHAVIOUR_FLAG_META[key];
            return (
              <div
                key={key}
                data-testid={`wizard-behaviour-flag-${key}`}
                role="switch"
                aria-checked={on}
                aria-label={meta.label}
                tabIndex={0}
                className={`flex items-center gap-4 px-4 py-3 rounded-xl border transition-colors cursor-pointer ${
                  on ? 'bg-white/5 border-white/15' : 'bg-transparent border-white/5 hover:border-white/10'
                }`}
                onClick={() => flipFlag(key)}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') {
                    e.preventDefault();
                    flipFlag(key);
                  }
                }}
              >
                <div className="flex-1 min-w-0">
                  <p className={`text-sm font-medium ${on ? 'text-white' : 'text-white/50'}`}>{meta.label}</p>
                  <p className="text-xs text-white/30 mt-0.5">{meta.description}</p>
                  {meta.offNote && !on && (
                    <p data-testid={`wizard-behaviour-flag-${key}-off-note`} className="text-xs text-amber-300 mt-1">{meta.offNote}</p>
                  )}
                </div>
                <Toggle enabled={on} />
              </div>
            );
          })}
        </div>
      </div>
      <BehaviourFlagConfirm
        flagKey={confirmKey}
        next={confirmNext}
        tenantLabel={`New client: ${form.internalName || form.slug || 'unnamed'}`}
        tenantName={form.internalName || form.slug || undefined}
        onCancel={() => setConfirmKey(null)}
        onConfirm={(key, next) => {
          setConfirmKey(null);
          setFlag(key, next);
        }}
      />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step: Review
// ─────────────────────────────────────────────────────────────────────────────

function ReviewStep({ form }: { form: OnboardingForm }) {
  const enabledFeatures = (Object.keys(FEATURE_META) as CreateFeatureKey[]).filter((k) => form.features[k]);

  return (
    <div className="space-y-5">
      <StepHeader title="Review & Confirm" description="Double-check the configuration before onboarding." />

      <div className="space-y-3">
        <ReviewSection title="Identity">
          <ReviewRow label="Slug"         value={form.slug} mono />
          <ReviewRow label="Internal name" value={form.internalName} />
          <ReviewRow label="Status"        value={form.status} />
          <ReviewRow label="Auto domain"   value={`${form.slug}.gifsy.in`} mono />
          {form.brandedDomain.trim() && (
            <ReviewRow label="Branded domain" value={form.brandedDomain.trim().toLowerCase()} mono />
          )}
        </ReviewSection>

        <ReviewSection title="Branding">
          <ReviewRow label="Display name"  value={form.displayName} />
          <ReviewRow label="Primary colour" value={form.primaryColor} mono />
          <ReviewRow label="Invoice prefix" value={form.invoicePrefix} mono />
          {form.supportEmail && <ReviewRow label="Support email" value={form.supportEmail} />}
        </ReviewSection>

        <ReviewSection title="Features">
          <div className="flex flex-wrap gap-1.5">
            {enabledFeatures.map((k) => (
              <span key={k} className="px-2 py-0.5 rounded-full bg-[var(--brand-primary)]/20 text-[var(--brand-primary)] text-xs font-medium border border-[var(--brand-primary)]/30">
                {FEATURE_META[k].label}
              </span>
            ))}
            {enabledFeatures.length === 0 && <span className="text-xs text-white/30">No features enabled</span>}
          </div>
        </ReviewSection>

        <ReviewSection title="Behaviour flags">
          <div className="flex flex-wrap gap-1.5">
            {BEHAVIOUR_FLAG_KEYS.filter((k) => form.behaviourFlags[k]).map((k) => (
              <span key={k} className="px-2 py-0.5 rounded-full bg-[var(--brand-primary)]/20 text-[var(--brand-primary)] text-xs font-medium border border-[var(--brand-primary)]/30">
                {BEHAVIOUR_FLAG_META[k].label}
              </span>
            ))}
            {!BEHAVIOUR_FLAG_KEYS.some((k) => form.behaviourFlags[k]) && <span className="text-xs text-white/30">None (all off)</span>}
          </div>
        </ReviewSection>

        <div className="bg-blue-500/10 border border-blue-500/20 rounded-xl px-4 py-3 text-xs text-blue-300">
          After onboarding: provision DNS for <code className="font-mono">{form.slug}.gifsy.in</code>
          {form.brandedDomain.trim() && <> and <code className="font-mono">{form.brandedDomain.trim().toLowerCase()}</code></>}
          , upload brand assets, and configure MSG91 credentials in environment variables.
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Success screen
// ─────────────────────────────────────────────────────────────────────────────

function SuccessScreen({ form }: { form: OnboardingForm }) {
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-5 text-center">
      <div className="w-16 h-16 rounded-2xl flex items-center justify-center text-2xl font-bold text-white"
        style={{ backgroundColor: form.primaryColor }}>
        {form.displayName[0] || <Building2 className="w-8 h-8" />}
      </div>
      <div>
        <h2 className="text-xl font-bold text-white">{form.displayName || form.internalName} onboarded!</h2>
        <p className="text-sm text-white/50 mt-1">
          Client <code className="font-mono text-white/70">{form.slug}</code> created and outlet-type configs provisioned.
        </p>
      </div>
      <div className="flex items-center gap-3 mt-2">
        <Link href="/gifsy/clients"
          className="px-4 py-2 bg-white/10 border border-white/20 text-white text-sm font-medium rounded-lg hover:bg-white/15 transition-colors">
          Back to Clients
        </Link>
        <Link href="/gifsy"
          className="px-4 py-2 bg-[var(--brand-primary)] text-white text-sm font-medium rounded-lg hover:opacity-90 transition-opacity">
          Platform Overview
        </Link>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared micro-components
// ─────────────────────────────────────────────────────────────────────────────

function StepHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="mb-5">
      <h2 className="text-base font-semibold text-white">{title}</h2>
      <p className="text-sm text-white/50 mt-0.5">{description}</p>
    </div>
  );
}

function Field({ label, hint, children, className = '' }: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      <label className="block text-xs font-medium text-white/60 mb-1.5">{label}</label>
      {children}
      {hint && <p className="text-xs text-white/30 mt-1">{hint}</p>}
    </div>
  );
}

function Toggle({ enabled }: { enabled: boolean }) {
  return (
    <div className={`relative w-10 h-5 rounded-full shrink-0 transition-colors pointer-events-none ${
      enabled ? 'bg-[var(--brand-primary)]' : 'bg-white/15'
    }`}>
      <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${
        enabled ? 'translate-x-5' : 'translate-x-0.5'
      }`} />
    </div>
  );
}

function ReviewSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border border-white/10 rounded-xl overflow-hidden">
      <div className="px-4 py-2.5 bg-white/5 border-b border-white/5">
        <p className="text-xs font-semibold text-white/50">{title}</p>
      </div>
      <div className="px-4 py-3 space-y-2">
        {children}
      </div>
    </div>
  );
}

function ReviewRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-xs text-white/40">{label}</span>
      <span className={`text-xs text-white/80 ${mono ? 'font-mono' : ''}`}>{value || '—'}</span>
    </div>
  );
}
