'use client';

import { use, useEffect, useState, useCallback, useRef } from 'react';
import Link from 'next/link';
import {
  ArrowLeft, CheckCircle, Clock, AlertCircle,
  Pencil, Save, X, ChevronDown, ChevronUp,
  Palette, Shield, Users, Bell, FileText, Wallet, Building2, ShoppingBag, Loader2,
  Settings, Power, Globe, Plus, Trash2, Star, Image as ImageIcon, Upload, ExternalLink, PiggyBank, Mail,
} from 'lucide-react';
import { validateTenantDomain, normalizeTenantDomain, TENANT_DOMAIN_SUFFIX, tenantSiteUrl } from '@/lib/platform/platform-admin';
import type { ClientConfig, FeatureKey, FeatureFlags } from '@/lib/platform/client-config';
import { OutletTypeConfigSection } from '@/components/admin/outlet-type-config-section';
import { BEHAVIOUR_FLAG_META, BEHAVIOUR_FLAG_KEYS, isBehaviourFlagOn, type BehaviourFlagKey } from '@/lib/platform/behaviour-flags';
import { getToken } from '@/lib/auth-client';
import { useCanManageHelpVideos } from '@/lib/help-videos-access';
import { useIsGifsyAdmin } from '@/lib/use-is-gifsy-admin';
import { BehaviourFlagConfirm } from '@/components/operator/behaviour-flag-confirm';
import { ScratchSetupButton } from '@/components/operator/scratch-setup-button';
import { Modal } from '@/components/ui/modal';
import { TicketRemarksEmailCard } from '@/components/operator/ticket-remarks-email-card';
import { ProgramTermsSection } from '@/components/operator/program-terms-section';
import { CreditDeductionsSection } from '@/components/operator/credit-deductions-section';
import { FundConsoleSection } from '@/components/operator/fund-console-section';
import { NotificationTemplatesEditor, UNSAVED_NOTIFICATIONS_MESSAGE } from '@/components/operator/notification-templates-editor';
import { useUnsavedChangesGuard } from '@/lib/use-unsaved-changes-guard';
import { PayoutTrackerRecipientsSection, UNSAVED_TRACKER_MESSAGE } from '@/components/operator/payout-tracker-recipients-section';

// ─────────────────────────────────────────────────────────────────────────────
// Feature metadata — label + description for each toggle
// ─────────────────────────────────────────────────────────────────────────────

const FEATURE_META: Record<FeatureKey, { label: string; description: string }> = {
  visibilityInvoiceModule:  { label: 'Invoice Module',       description: 'GST invoice generation and download for partners' },
  kycApprovalFlow:          { label: 'KYC Approval Flow',    description: 'Multi-level KYC verification workflow for outlets' },
  campaignEnrollmentForm:   { label: 'Enrollment Forms',     description: 'Open / mixed campaigns with custom enrollment forms' },
  salesTeamApp:             { label: 'Sales Team App',       description: 'Mobile app and portal access for sales officers' },
  walletModule:             { label: 'Wallet Module',        description: 'Points wallet, redemption & payout capabilities' },
  referralModule:           { label: 'Referral Module',      description: 'Outlet-referral rewards and tracking' },
  selfEnrollmentAllowed:    { label: 'Self-Enrollment',      description: 'Partners can self-accept schemes (no sales team required)' },
  nonKycOutletCampaigns:    { label: 'Non-KYC Campaigns',   description: 'Campaigns can target outlets that have not completed KYC' },
  multiLevelApproval:       { label: 'Multi-Level Approval', description: 'Require two or more approval levels in hierarchy' },
  rbacEnforcement:          { label: 'RBAC Enforcement',     description: 'Enforce permission checks on admin routes for this tenant (requires RBAC_ENFORCEMENT env=true)' },
  hubbleVoucherEnabled:     { label: 'Hubble Voucher Auto-Issue', description: 'Auto-issue the Amazon Pay voucher on a GIFT_CARD redemption (needs a Hubble productId on the item + Hubble credentials). Money path — leave OFF unless integrated.' },
  rlpBscView:               { label: 'RLP/BSC Sales Toggle', description: 'Show the RLP/BSC outlet-type toggle on the sales-team dashboard (scopes targets, comparison, trend; gates Visibility to RLP). Button labels come from the outlet-type display names.' },
  catalogueMrpSlash:        { label: 'Catalogue MRP Slash', description: "Show each item's MRP (converted to points at the tenant's rate) as a struck-through list price above the redeem points. Only appears where an MRP is set and is above the redeem price." },
  partnerDashboardV2:       { label: 'Partner Dashboard V2 (Trade)', description: "Bajaj trade partner dashboard: hides the trend chart, enlarges the points balance + Redeem, shows a 'to go' banner in the hero, and adds a this-month-vs-last-month primary-KPI card." },
  captureBankAtRedemption:  { label: 'Capture bank/UPI at redemption', description: 'Let a wholesaler with no beneficiary on file add bank/UPI in-flow at Redeem → Cash (same form/rules as KYC). Captured details stay hidden from Store Information until a payout on them completes.' },
  helpVideos:               { label: 'Help & videos', description: 'Show a "Help & videos" entry on the sales and partner Profile: short how-to videos with numbered steps. Manage the guides from the Help & videos link at the top of the client page. When off, no entry is shown and the help endpoints refuse.' },
  wholesalerPayoutInclActivation: { label: 'Wallet: "Incl. Activation" (wholesalers)', description: 'Show a small "Incl. Activation" line under "Lifetime Payout" on a wholesaler\'s wallet card. Display only; retailers never see it.' },
  offerTiles:               { label: "This month's offers", description: "Turns on the whole offers feature: the This Month's Offers admin page and the offer tiles on the partner dashboard. When off, partners see no offers section." },
  salesImport:              { label: 'Sales Import (DMS file)', description: "Upload the distributor invoice-line file to compute importer-owned KPI achievements per month. Leave OFF unless the tenant's column mapping and KPIs are configured." },
  scratchCards:             { label: 'Scratch cards module', description: 'Turns on the scratch-card module for this client: staff scratch-card pages and the outlet scratch links. When off, the scratch pages are not available and outlet links stop working.' },
  scratchOnly:              { label: 'Scratch-only client', description: 'Staff can use only scratch cards; every other screen and API is blocked (Gifsy is never blocked). Needs the Scratch cards module ON first; turn this off before turning the module off.' },
  scratchHideTier:          { label: 'Hide the tier from reps and outlets', description: 'Scratch cards: the lowest sales rung (ISR / XSR) and the outlet page never see which club / tier a card is (e.g. Classic / Privilege / Elite) — reps see one "cards in hand" total. SO and above, head office, Gifsy and MIS still see tiers. Message templates may not use the club variable while this is on.' },
  scratchOutletMapping:     { label: 'Outlet beats + ISR mapping', description: 'Scratch cards: the outlet list gets Beat ID, Beat Name and ISR ID. An outlet mapped to an ISR can get cards only from that ISR or their managers (unmapped outlets: anyone in the sales team). Reps pick the outlet from a search list, and can add a new outlet with just its name and beat — its outlet ID stays blank until head office adds it in the outlet list.' },
  scratchOneRedemptionPerOutlet: { label: 'One redemption per outlet per campaign', description: 'An outlet (by outlet ID, or by name + beat when it has no ID) can be given cards only once in each campaign.' },
  scratchFreeOutletName:    { label: 'Outlet name is free text (no character rules)', description: 'Scratch cards: an outlet name can contain any characters (brackets, #, @, digits, web addresses, emoji, any language). Line breaks, tabs and invisible characters are still removed and extra spaces collapsed. Up to 100 characters.' },
  spinWheel:                { label: 'Spin the Wheel module', description: 'Turns on Spin the Wheel for this client: the staff wheel pages, the partner app page and the campaign links. When off, none of them work.' },
  spinOnly:                 { label: 'Wheel-only client', description: 'Staff can use only Spin the Wheel; every other screen and API is blocked (Gifsy is never blocked). Needs the Spin the Wheel module ON first, and Scratch cards and Scratch-only OFF; turn this off before turning the module off.' },
};

/**
 * Scratch sub-switches: per-client scratch settings shown (indented, under "Scratch cards module") ONLY while that
 * module is ON — never offered to a tenant without scratch cards. Add a key here to put another scratch switch beside
 * these (each key also needs a FEATURE_META entry + the backend BOOLEAN_FEATURE_KEYS / console projection).
 */
const SCRATCH_SUB_FEATURE_KEYS: readonly FeatureKey[] = ['scratchHideTier', 'scratchOutletMapping', 'scratchOneRedemptionPerOutlet', 'scratchFreeOutletName'];

const FEATURE_KEYS = Object.keys(FEATURE_META) as FeatureKey[];

/** Confirm copy before switching `scratchOnly` ON (the backend ScratchOnlyGuard then refuses everything else). */
const SCRATCH_ONLY_CONFIRM_TEXT =
  "Scratch-only blocks every non-scratch screen and API for this brand's staff (Gifsy is never blocked). Turn it on?";
/** The same question for `spinOnly` (the same backend guard). */
const SPIN_ONLY_CONFIRM_TEXT =
  "Wheel-only blocks every screen and API except Spin the Wheel for this brand's staff (Gifsy is never blocked). Turn it on?";

// ─────────────────────────────────────────────────────────────────────────────
// Platform self-bill invoicing identity — PLATFORM-FIXED (no per-tenant store).
// Mirrors the backend TECH_GIFSY constant in api/src/invoices/invoice.helpers.ts.
// Every visibility invoice is self-billed by Tech Gifsy Solutions Ltd; the invoice
// number format is hardcoded `TGSL-VIS-<OUTLET>-<YYYYMM>-<SEQ>`. Display-only.
// ─────────────────────────────────────────────────────────────────────────────

const PLATFORM_INVOICING = {
  legalName: 'Tech Gifsy Solutions Limited',
  gstin:     '19AAACT9811F1Z9',
  pan:       'AAACT9811F',
  state:     'West Bengal',
  address:   '16, India Exchange Place, Kolkata, West Bengal 700001',
  sacCode:   '998361',
  numberFormat: 'TGSL-VIS-<OUTLET>-<YYYYMM>-<SEQ>',
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Branding assets — the 4 upload slots and which branding-blob URL each fills.
// `kind` is the multipart field the backend expects; the mapped field is where
// the returned URL lands in BrandingConfig (and drives the preview).
// ─────────────────────────────────────────────────────────────────────────────

type BrandingAssetKind = 'logo' | 'wordmarkWhite' | 'wordmarkColor' | 'favicon';

/** The branding-blob URL fields the asset uploads write to (all string-valued). */
type BrandingAssetField = 'logoUrl' | 'wordmarkWhiteUrl' | 'wordmarkColorUrl' | 'faviconUrl';

const BRANDING_ASSET_FIELD: Record<BrandingAssetKind, BrandingAssetField> = {
  logo:          'logoUrl',
  wordmarkWhite: 'wordmarkWhiteUrl',
  wordmarkColor: 'wordmarkColorUrl',
  favicon:       'faviconUrl',
};

const BRANDING_ASSET_META: { kind: BrandingAssetKind; label: string; hint: string; dark?: boolean }[] = [
  { kind: 'logo',          label: 'Logo',            hint: 'Square mark — app icon / hexagon slot' },
  { kind: 'wordmarkWhite', label: 'Wordmark (white)', hint: 'For DARK surfaces (sales navy header, sidebar)', dark: true },
  { kind: 'wordmarkColor', label: 'Wordmark (colour)', hint: 'For LIGHT surfaces (white partner header, scratch-card outlet page and phone header) — use a PNG with a transparent background' },
  { kind: 'favicon',       label: 'Favicon',         hint: 'Browser-tab icon' },
];

// ─────────────────────────────────────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────────────────────────────────────

// B3 (#49): the per-client detail now reads the REAL `clients` table via
// GET /api/gifsy/clients/:slug (was the static lib/platform/client-registry mock).
// The backend omits msg91AuthKey (never sent to the browser); the editor never
// reads it, so we fill a server-side-only placeholder to satisfy the type.
type ClientDetail = Omit<ClientConfig, 'notifications'> & {
  notifications: Omit<ClientConfig['notifications'], 'msg91AuthKey'>;
};

export default function ClientConfigPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const [config, setConfig] = useState<ClientConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/gifsy/clients/${slug}`, { headers: { Authorization: `Bearer ${getToken() ?? ''}` } })
      .then(async (r) => {
        if (r.status === 404) { if (!cancelled) setNotFound(true); return null; }
        const j = await r.json();
        if (!j.success) throw new Error(j.error || 'Failed to load client');
        return j.data as ClientDetail;
      })
      .then((detail) => {
        if (cancelled || !detail) return;
        setConfig({
          ...detail,
          notifications: { ...detail.notifications, msg91AuthKey: '••• (server-side only)' },
        } as ClientConfig);
      })
      .catch(() => { if (!cancelled) setError('Could not load client'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [slug]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-24 gap-3 text-white/40 text-sm">
        <Loader2 className="w-6 h-6 animate-spin" />
        Loading client…
      </div>
    );
  }

  if (notFound || error || !config) {
    return (
      <div className="flex flex-col items-center justify-center py-24 gap-4">
        <Building2 className="w-10 h-10 text-white/20" />
        <p className="text-white/50 text-sm">
          {notFound
            ? <>Client <code className="font-mono">{slug}</code> not found.</>
            : (error ?? 'Could not load client.')}
        </p>
        <Link href="/gifsy/clients" className="text-[var(--brand-primary)] text-sm hover:underline">
          ← Back to Clients
        </Link>
      </div>
    );
  }

  return <ClientConfigEditor initialConfig={config} />;
}

// ─────────────────────────────────────────────────────────────────────────────
// Editor — full client component
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The subset of fields the real PATCH /api/gifsy/clients/:slug endpoint accepts.
 * Any subset may be sent; only the edited fields are included in a save.
 */
/** Max app-name length (mirrors the API's APP_NAME_MAX_LENGTH). */
const APP_NAME_MAX = 40;

interface ClientPatchBody {
  status?: ClientConfig['status'];
  internalName?: string;
  displayName?: string;
  /** Installed-app / tab / header name (branding.appName). '' clears it → falls back to displayName. */
  appName?: string;
  primaryColor?: string;
  supportEmail?: string;
  supportPhone?: string;
  /** Feature-flag toggles — merged key-by-key into the tenant's features blob by the backend.
   *  `partnerApp` is nested and deep-merged server-side (send only the keys being changed). */
  features?: Partial<Record<FeatureKey | BehaviourFlagKey, boolean>> & {
    partnerApp?: Partial<FeatureFlags['partnerApp']>;
  };
}

/** Shape returned by the PATCH endpoint (subset we merge back into local config).
 *  The service returns a FLAT projection (displayName/primaryColor/... at the top level,
 *  NOT nested under `branding`) — matching createClient/listClients. */
interface ClientPatchResponse {
  id: string;
  internalName: string;
  status: ClientConfig['status'];
  displayName?: string;
  /** '' when unset/cleared. */
  appName?: string;
  primaryColor?: string;
  supportEmail?: string;
  supportPhone?: string;
  features?: Partial<FeatureFlags>;
}

function ClientConfigEditor({ initialConfig }: { initialConfig: ClientConfig }) {
  const [config, setConfig] = useState<ClientConfig>(initialConfig);
  const [saved, setSaved]   = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Help & videos authoring is GIFSY_ADMIN-only (API-enforced) — hide the link from GIFSY_STAFF.
  const canManageHelpVideos = useCanManageHelpVideos();
  // The per-client Ticket remarks email is GIFSY_ADMIN-only (API-enforced) — owner-only card.
  const isGifsyAdmin = useIsGifsyAdmin();
  // Unsaved edits in the Notifications section (templates editor OR sender IDs) → "Unsaved changes"
  // on the section header + ONE leave-page guard (unload, in-app links, Back).
  const [ntDirty, setNtDirty] = useState(false);
  const [senderDirty, setSenderDirty] = useState(false);
  const notificationsDirty = (isGifsyAdmin && ntDirty) || senderDirty;
  // Unsaved edits to the daily payout-tracker email recipients share the SAME single leave-page guard.
  const [trackerDirty, setTrackerDirty] = useState(false);
  useUnsavedChangesGuard(
    notificationsDirty || trackerDirty,
    notificationsDirty ? UNSAVED_NOTIFICATIONS_MESSAGE : UNSAVED_TRACKER_MESSAGE,
  );

  // The console's OWN host decides whether a tenant link needs the `uat-` staging marker, so a
  // staging console links to the staging site (not prod, which 404s for a staging-only tenant).
  // Set after mount: SSR + first client render use '' (prod form, identical → no hydration
  // mismatch), then the effect fills in the real host and the link re-renders env-correct.
  const [consoleHost, setConsoleHost] = useState('');
  useEffect(() => { setConsoleHost(window.location.host); }, []);

  /** Flash a "Saved" indicator briefly (used by the in-memory-only sections) */
  const flashSaved = useCallback(() => {
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  }, []);

  /**
   * REAL persistence: PATCH /api/gifsy/clients/:slug (proxied to the backend
   * /v1/gifsy/clients/:slug, GIFSY_ADMIN). Sends only the passed (changed) fields,
   * then merges the returned client back into local state. Unlike the in-memory
   * sections below, this is durable.
   */
  const saveClientDetailed = useCallback(async (patch: ClientPatchBody): Promise<{ ok: boolean; error?: string }> => {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/gifsy/clients/${config.slug}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getToken() ?? ''}`,
        },
        body: JSON.stringify(patch),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.success) {
        throw new Error(j?.error || 'Save failed');
      }
      const updated = j.data as ClientPatchResponse;
      // Merge the authoritative server response back into local state. The response is
      // FLAT (updated.displayName, not updated.branding.displayName) — reading it nested
      // made every branding/invoicing edit fall back to the OLD value + visually revert
      // after "Saved". Fall back to the submitted `patch` when the server omits a field.
      setConfig((prev) => ({
        ...prev,
        internalName: updated.internalName ?? prev.internalName,
        status: updated.status ?? prev.status,
        branding: {
          ...prev.branding,
          displayName:  updated.displayName  ?? patch.displayName  ?? prev.branding.displayName,
          appName:      updated.appName      ?? patch.appName?.trim() ?? prev.branding.appName,
          primaryColor: updated.primaryColor ?? patch.primaryColor ?? prev.branding.primaryColor,
          supportEmail: updated.supportEmail ?? patch.supportEmail ?? prev.branding.supportEmail,
          supportPhone: updated.supportPhone ?? patch.supportPhone ?? prev.branding.supportPhone,
        },
        // Feature toggles: start from prev, fold in the server's returned blob, then let the
        // SUBMITTED patch win last — we know exactly which keys we just changed, so a partial
        // server projection can never silently revert a toggle (undefined patch.features → no-op).
        // `partnerApp` is NESTED: deep-merge it in the same order (prev → server → submitted) so a
        // partial tab PATCH never replaces the whole block with just the one changed key.
        features: {
          ...prev.features,
          ...((updated.features ?? {}) as Partial<FeatureFlags>),
          ...((patch.features ?? {}) as Partial<FeatureFlags>),
          partnerApp: {
            ...prev.features.partnerApp,
            ...(updated.features?.partnerApp ?? {}),
            ...(patch.features?.partnerApp ?? {}),
          },
        },
      }));
      flashSaved();
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Save failed';
      setSaveError(msg);
      return { ok: false, error: msg };
    } finally {
      setSaving(false);
    }
  }, [config.slug, flashSaved]);

  /** Boolean form for the sections that show their own generic message. */
  const saveClient = useCallback(
    async (patch: ClientPatchBody): Promise<boolean> => (await saveClientDetailed(patch)).ok,
    [saveClientDetailed],
  );

  /**
   * REAL persistence for the tenant's custom-domain set. The backend RECONCILES
   * the stored set to the supplied one (canonical `<slug>.gifsy.in` is always kept)
   * and re-derives the primary. The PATCH projection does NOT echo domains, so we
   * refetch the detail afterwards to read the authoritative primary-first ordering.
   * Returns a 409 conflict message (domain already assigned to another tenant)
   * cleanly for the caller to surface.
   */
  const saveDomains = useCallback(async (domains: string[]): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch(`/api/gifsy/clients/${config.slug}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() ?? ''}` },
        body: JSON.stringify({ domains }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.success) {
        // 409 domain clash surfaces here as { success:false, error:'Domain … already assigned …' }
        return { ok: false, error: j?.error || j?.message || `Save failed (HTTP ${res.status})` };
      }
      // Refetch the detail to get the canonical primary-first domain ordering.
      const detailRes = await fetch(`/api/gifsy/clients/${config.slug}`, {
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
      });
      const detailJson = await detailRes.json().catch(() => null);
      const nextDomains: string[] | undefined = detailJson?.success ? detailJson.data?.domains : undefined;
      // On refetch success use the authoritative primary-first set; if the refetch
      // FAILED, keep the prior (server-derived) domains rather than the sent list —
      // the sent list omits the backend-appended canonical and isn't primary-first,
      // so it would transiently look unroutable. Self-heals on the next full load.
      setConfig((prev) => ({ ...prev, domains: nextDomains ?? prev.domains }));
      flashSaved();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Network error — please try again.' };
    }
  }, [config.slug, flashSaved]);

  /**
   * REAL persistence for the MSG91 sender IDs. Deep-merged server-side into the notifications
   * blob, so the legacy templateIds (read-only, unused by any sender) and msg91AuthKey (never sent
   * to the browser) are left untouched.
   */
  const saveNotifications = useCallback(async (
    n: Pick<ClientConfig['notifications'], 'whatsappSenderId' | 'smsSenderId'>,
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch(`/api/gifsy/clients/${config.slug}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() ?? ''}` },
        body: JSON.stringify({ notifications: n }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.success) {
        return { ok: false, error: j?.error || j?.message || `Save failed (HTTP ${res.status})` };
      }
      setConfig((prev) => ({ ...prev, notifications: { ...prev.notifications, ...n } }));
      flashSaved();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Network error — please try again.' };
    }
  }, [config.slug, flashSaved]);

  /**
   * REAL upload of a branding image (logo / white wordmark / colour wordmark /
   * favicon). Multipart to the branding-asset endpoint (which sniffs magic bytes,
   * caps at 5 MB, and persists the returned URL onto the branding blob), then the
   * returned URL is merged into local state to drive the preview.
   */
  const uploadAsset = useCallback(async (
    kind: BrandingAssetKind,
    file: File,
  ): Promise<{ ok: boolean; url?: string; error?: string }> => {
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('kind', kind);
      const res = await fetch(`/api/gifsy/clients/${config.slug}/branding-asset`, {
        method: 'POST',
        // Do NOT set Content-Type — the browser sets the multipart boundary.
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
        body: fd,
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.success || !j.data?.url) {
        return { ok: false, error: j?.error || j?.message || `Upload failed (HTTP ${res.status})` };
      }
      const url = j.data.url as string;
      const field = BRANDING_ASSET_FIELD[kind];
      setConfig((prev) => ({ ...prev, branding: { ...prev.branding, [field]: url } }));
      flashSaved();
      return { ok: true, url };
    } catch {
      return { ok: false, error: 'Network error — please try again.' };
    }
  }, [config.slug, flashSaved]);

  /**
   * REAL persistence for the tenant's Product Brands list. The PATCH endpoint merges
   * `productBrands` into the branding blob (that IS its real store), so this is durable
   * — unlike the other in-memory branding fields which live in Client settings. The
   * PATCH projection echoes productBrands, so we merge the authoritative value back.
   */
  const saveProductBrands = useCallback(async (
    productBrands: string[],
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch(`/api/gifsy/clients/${config.slug}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() ?? ''}` },
        body: JSON.stringify({ productBrands }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.success) {
        return { ok: false, error: j?.error || j?.message || `Save failed (HTTP ${res.status})` };
      }
      const next = (j.data?.productBrands as string[] | undefined) ?? productBrands;
      setConfig((prev) => ({ ...prev, branding: { ...prev.branding, productBrands: next } }));
      flashSaved();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Network error — please try again.' };
    }
  }, [config.slug, flashSaved]);

  return (
    <div className="space-y-6">
      {/* Breadcrumb + header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Link
            href="/gifsy/clients"
            className="inline-flex items-center gap-1 text-xs text-white/40 hover:text-white/70 transition-colors mb-2"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Clients
          </Link>
          <div className="flex items-center gap-3">
            <div
              className="w-10 h-10 rounded-xl flex items-center justify-center text-sm font-bold text-white shrink-0"
              style={{ backgroundColor: config.branding.primaryColor }}
            >
              {config.branding.displayName[0]}
            </div>
            <div>
              <h1 className="text-xl font-bold text-white">{config.branding.displayName}</h1>
              <p className="text-sm text-white/40 flex items-center gap-1.5 flex-wrap">
                <span>{config.internalName} ·</span>
                {(() => {
                  const url = tenantSiteUrl(`${config.slug}${TENANT_DOMAIN_SUFFIX}`, consoleHost);
                  return (
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Open the tenant site (uses this console's environment)"
                      className="inline-flex items-center gap-1 font-mono text-xs text-sky-400 hover:text-sky-300 hover:underline"
                    >
                      {url.replace(/^https:\/\//, '')}
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  );
                })()}
              </p>
            </div>
          </div>
        </div>

        {/* Status pill + saved indicator */}
        <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
          {/* Straight into this client's scratch-card setup (switches in like "Work in brand"). Only while the module is
              on, and only for GIFSY_ADMIN — /scratch does not admit GIFSY_STAFF (PORTAL_ROLES.scratch), so a staff
              user would be switched in and then bounced back to /gifsy still assumed. Blocked while the page holds
              unsaved edits that arm the leave-page prompt (the switch would happen before that prompt). */}
          {isGifsyAdmin && config.features.scratchCards === true && (
            <ScratchSetupButton slug={config.slug} hasUnsavedChanges={notificationsDirty || trackerDirty} />
          )}
          {canManageHelpVideos && (
            <Link
              href={`/gifsy/clients/${encodeURIComponent(config.slug)}/help-videos`}
              data-testid="client-help-videos-link"
              className="text-xs text-sky-400 hover:text-sky-300 border border-white/10 px-3 py-1.5 rounded-lg"
            >
              Help &amp; videos
            </Link>
          )}
          {saved && (
            <span className="flex items-center gap-1.5 text-xs text-green-400 bg-green-500/10 border border-green-500/20 px-3 py-1.5 rounded-lg">
              <CheckCircle className="w-3.5 h-3.5" />
              Saved
            </span>
          )}
          <StatusPill status={config.status} />
        </div>
      </div>

      {/* REAL client-settings editor (status + core branding → PATCH) */}
      <Section icon={Settings} title="Client settings" defaultOpen>
        <ClientSettingsSection
          config={config}
          saving={saving}
          error={saveError}
          onSave={saveClient}
        />
      </Section>

      {/* Custom domains (§A-DOMAIN) — REAL persistence via PATCH { domains } */}
      <Section icon={Globe} title="Domains" defaultOpen>
        <DomainsSection config={config} onSave={saveDomains} />
      </Section>

      {/* Brand assets — REAL uploads via the branding-asset endpoint */}
      <Section icon={ImageIcon} title="Brand Assets">
        <BrandAssetsSection config={config} onUpload={uploadAsset} />
      </Section>

      {/* Product Brands — REAL persistence via PATCH { productBrands } (branding blob) */}
      <Section icon={Palette} title="Product Brands" defaultOpen>
        <ProductBrandsSection config={config} onSave={saveProductBrands} />
      </Section>

      <Section icon={Shield} title="Feature Flags" defaultOpen>
        <FeatureFlagsSection config={config} onSave={saveClientDetailed} saving={saving} />
      </Section>

      {/* Runtime BEHAVIOUR flags (not modules) — same PATCH features path, one key at a time */}
      <Section icon={Power} title="Behaviour flags" defaultOpen>
        <BehaviourFlagsSection config={config} onSave={saveClient} saving={saving} />
      </Section>

      {/* Support tickets — the client's shared "Ticket remarks email" (GIFSY_ADMIN only; API-enforced) */}
      {isGifsyAdmin && (
        <Section icon={Bell} title="Support tickets" defaultOpen>
          <TicketRemarksEmailCard slug={config.slug} />
        </Section>
      )}

      {/* Programme T&C PDF (GIFSY_ADMIN only; API-enforced) — opened from the sales KYC consent + partner profile.
          Deep link: /gifsy/clients/<slug>#program-terms. */}
      {isGifsyAdmin && (
        <Section icon={FileText} title="Programme Terms & Conditions" id="program-terms">
          <ProgramTermsSection slug={config.slug} clientName={config.branding.displayName} />
        </Section>
      )}

      {/* Partner-app tab visibility (features.partnerApp) — same PATCH, nested deep-merge */}
      <Section icon={Users} title="Partner app tabs">
        <PartnerAppTabsSection config={config} onSave={saveClient} saving={saving} />
      </Section>

      <Section icon={Users} title="Partner Classes">
        <PartnerClassesSection config={config} />
      </Section>

      <Section icon={Building2} title="Approval Hierarchy">
        <HierarchySection config={config} />
      </Section>

      {/* Notifications — ONE area per client: MSG91 sender IDs + (owner only) the per-trigger
          notification templates for THIS client (moved here from /gifsy/notification-templates,
          2026-11-28; edits :slug directly, no assume step). Deep link: /gifsy/clients/<slug>#notifications. */}
      <Section
        icon={Bell}
        title="Notifications"
        id="notifications"
        keepMounted
        badge={notificationsDirty ? (
          <span data-testid="notifications-unsaved" className="text-[11px] font-medium text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-full px-2 py-0.5">
            Unsaved changes
          </span>
        ) : null}
      >
        <div className="space-y-6">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-white/40 pt-2">Sender IDs (MSG91)</p>
            <NotificationsSection config={config} onSave={saveNotifications} onDirtyChange={setSenderDirty} />
          </div>
          {isGifsyAdmin && (
            <div className="border-t border-white/5 pt-4" data-testid="client-notification-templates">
              <p className="text-xs font-semibold uppercase tracking-wide text-white/40 mb-3">Notification templates</p>
              <NotificationTemplatesEditor slug={config.slug} onDirtyChange={setNtDirty} />
            </div>
          )}
        </div>
      </Section>

      {/* Invoicing — READ-ONLY (platform-fixed self-bill identity, no per-tenant store) */}
      <Section icon={FileText} title="Invoicing">
        <InvoicingSection />
      </Section>

      {/* Wallet — REAL money-path settings via /api/gifsy/clients/:slug/wallet-settings */}
      <Section icon={Wallet} title="Wallet Settings">
        <WalletSettingsSection slug={config.slug} />
      </Section>

      {/* Credits-upload negative-points deductions money switch. API-enforced: GIFSY_ADMIN changes it; GIFSY_STAFF
          (tenancy:read + a grant) see it read-only (same posture as the payout-tracker section).
          GET/PUT /api/gifsy/clients/:slug/credit-deductions. Deep link: /gifsy/clients/<slug>#credit-deductions. */}
      <Section icon={Wallet} title="Credits upload deductions" id="credit-deductions">
        <CreditDeductionsSection slug={config.slug} clientName={config.branding.displayName} />
      </Section>

      <Section icon={ShoppingBag} title="Outlet Type Configuration">
        <OutletTypeConfigSection clientId={config.slug} />
      </Section>

      {/* Fund — agency fee, voucher item discounts, low-balance alert (owner D6; /admin/fund shows them read-only).
          Deep link: /gifsy/clients/<slug>#fund opens + scrolls to this section. API-enforced (payouts:read / manage_fund). */}
      <Section icon={PiggyBank} title="Fund" id="fund">
        <FundConsoleSection slug={config.slug} />
      </Section>

      {/* Daily payout-tracker email — the client's To / CC lists (GET/PUT /api/gifsy/clients/:slug/payout-tracker…).
          Schedule + on/off are read-only here (Gifsy tech team). API-enforced: GIFSY_ADMIN edits; GIFSY_STAFF read-only
          (tenancy:read + tenant grant). The client's own admin edits the same lists in Admin → Settings.
          keepMounted: staged edits survive a collapse. Deep link: /gifsy/clients/<slug>#payout-tracker-email. */}
      <Section
        icon={Mail}
        title="Daily payout-tracker email"
        id="payout-tracker-email"
        keepMounted
        badge={trackerDirty ? (
          <span data-testid="tracker-unsaved" className="text-[11px] font-medium text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-full px-2 py-0.5">
            Unsaved changes
          </span>
        ) : null}
      >
        <PayoutTrackerRecipientsSection slug={config.slug} onDirtyChange={setTrackerDirty} />
      </Section>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Collapsible section wrapper
// ─────────────────────────────────────────────────────────────────────────────

function Section({
  icon: Icon, title, children, defaultOpen = false, id, keepMounted = false, badge,
}: {
  icon: React.ElementType;
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  /** Anchor id — a URL hash matching it (#id) opens the section and scrolls to it. */
  id?: string;
  /** Once first opened, keep the children MOUNTED (hidden) when collapsed, so unsaved edits inside
   *  survive a collapse. Still lazy: nothing mounts (or fetches) until the first open. */
  keepMounted?: boolean;
  /** Optional marker shown next to the title (e.g. "Unsaved changes"). */
  badge?: React.ReactNode;
}) {
  const hashHit = () => !!id && typeof window !== 'undefined' && window.location.hash === `#${id}`;
  const [open, setOpen] = useState(() => defaultOpen || hashHit());
  const [everOpened, setEverOpened] = useState(open);
  useEffect(() => { if (open) setEverOpened(true); }, [open]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!hashHit()) return;
    setOpen(true);
    ref.current?.scrollIntoView?.({ block: 'start' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  return (
    <div id={id} ref={ref} className="border border-white/10 rounded-xl overflow-hidden">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between px-5 py-4 hover:bg-white/5 transition-colors"
      >
        <div className="flex items-center gap-2.5 flex-wrap">
          <Icon className="w-4 h-4 text-white/50" />
          <span className="text-sm font-semibold text-white">{title}</span>
          {badge}
        </div>
        {open
          ? <ChevronUp className="w-4 h-4 text-white/40" />
          : <ChevronDown className="w-4 h-4 text-white/40" />}
      </button>
      {(open || (keepMounted && everOpened)) && (
        <div className="px-5 pb-5 pt-1 border-t border-white/5" hidden={!open}>
          {children}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Status pill (read-only header badge; the editable control lives in Client settings)
// ─────────────────────────────────────────────────────────────────────────────

const STATUS_LABEL: Record<ClientConfig['status'], string> = {
  ACTIVE: 'Active', ONBOARDING: 'Onboarding', INACTIVE: 'Inactive',
};

function StatusPill({ status }: { status: ClientConfig['status'] }) {
  const Icon = status === 'ACTIVE' ? CheckCircle : status === 'ONBOARDING' ? Clock : AlertCircle;
  const color = status === 'ACTIVE' ? 'text-green-400 bg-green-500/20 border-green-500/30'
    : status === 'ONBOARDING' ? 'text-amber-400 bg-amber-500/20 border-amber-500/30'
    : 'text-red-400 bg-red-500/20 border-red-500/30';

  return (
    <span
      data-testid="client-status-pill"
      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border ${color}`}
    >
      <Icon className="w-3.5 h-3.5" />
      {STATUS_LABEL[status]}
    </span>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Client settings section — REAL persistence (status + core branding) via PATCH
// ─────────────────────────────────────────────────────────────────────────────

function ClientSettingsSection({
  config, saving, error, onSave,
}: {
  config: ClientConfig;
  saving: boolean;
  error: string | null;
  onSave: (patch: ClientPatchBody) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<Required<Omit<ClientPatchBody, 'features'>>>({
    status:        config.status,
    internalName:  config.internalName,
    displayName:   config.branding.displayName,
    appName:       config.branding.appName ?? '',
    primaryColor:  config.branding.primaryColor,
    supportEmail:  config.branding.supportEmail,
    supportPhone:  config.branding.supportPhone,
  });

  // Keep the draft in sync when the config changes underneath us (e.g. after a save
  // merges the server response, or the one-click Activate flips the status).
  useEffect(() => {
    setDraft({
      status:        config.status,
      internalName:  config.internalName,
      displayName:   config.branding.displayName,
      appName:       config.branding.appName ?? '',
      primaryColor:  config.branding.primaryColor,
      supportEmail:  config.branding.supportEmail,
      supportPhone:  config.branding.supportPhone,
    });
  }, [config]);

  /** Only the fields that actually changed from the current saved config. */
  const buildChangedPatch = (): ClientPatchBody => {
    const patch: ClientPatchBody = {};
    if (draft.status        !== config.status)                 patch.status        = draft.status;
    if (draft.internalName  !== config.internalName)           patch.internalName  = draft.internalName;
    if (draft.displayName   !== config.branding.displayName)   patch.displayName   = draft.displayName;
    if (draft.appName.trim() !== (config.branding.appName ?? '')) patch.appName    = draft.appName.trim();
    if (draft.primaryColor  !== config.branding.primaryColor)  patch.primaryColor  = draft.primaryColor;
    if (draft.supportEmail  !== config.branding.supportEmail)  patch.supportEmail  = draft.supportEmail;
    if (draft.supportPhone  !== config.branding.supportPhone)  patch.supportPhone  = draft.supportPhone;
    return patch;
  };

  const dirty = Object.keys(buildChangedPatch()).length > 0;

  return (
    <div className="space-y-4 pt-2">
      {/* One-click Activate — removes the ONBOARDING dead-end */}
      {config.status === 'ONBOARDING' && (
        <div className="flex items-center gap-3 bg-amber-500/10 border border-amber-500/20 rounded-xl px-4 py-3">
          <Clock className="w-4 h-4 text-amber-400 shrink-0" />
          <p className="text-xs text-amber-200 flex-1">
            This client is still onboarding and is not live for its users yet.
          </p>
          <button
            data-testid="activate-client"
            disabled={saving}
            onClick={() => onSave({ status: 'ACTIVE' })}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-green-500 text-white text-xs font-semibold rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50 shrink-0"
          >
            <Power className="w-3.5 h-3.5" />
            Activate
          </button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <Field label="Status">
          <select
            data-testid="status-select"
            value={draft.status}
            onChange={(e) => setDraft((p) => ({ ...p, status: e.target.value as ClientConfig['status'] }))}
            className={INPUT_CLS + ' cursor-pointer'}
          >
            <option value="ONBOARDING">Onboarding</option>
            <option value="ACTIVE">Active</option>
            <option value="INACTIVE">Inactive</option>
          </select>
        </Field>
        <Field label="Internal name">
          <input data-testid="internal-name-input" value={draft.internalName}
            onChange={(e) => setDraft((p) => ({ ...p, internalName: e.target.value }))}
            className={INPUT_CLS} />
        </Field>
        <Field label="Display name">
          <input data-testid="display-name-input" value={draft.displayName}
            onChange={(e) => setDraft((p) => ({ ...p, displayName: e.target.value }))}
            className={INPUT_CLS} />
        </Field>
        <Field label="App name (shown under the app icon)">
          <input data-testid="app-name-input" value={draft.appName} maxLength={APP_NAME_MAX}
            placeholder={draft.displayName || 'Defaults to the display name'}
            onChange={(e) => setDraft((p) => ({ ...p, appName: e.target.value }))}
            className={INPUT_CLS} />
          <p className="text-[11px] text-white/40 mt-1">
            Installed-app label, install prompt, browser tab, sign-in and app headers. Leave blank to use
            the display name. The display name stays on consent text, PDFs, emails and reports.
          </p>
        </Field>
        <Field label="Primary colour">
          <div className="flex items-center gap-2">
            <input type="color" value={draft.primaryColor}
              onChange={(e) => setDraft((p) => ({ ...p, primaryColor: e.target.value }))}
              className="w-9 h-9 rounded-lg border border-white/20 bg-transparent cursor-pointer p-0.5" />
            <input value={draft.primaryColor}
              onChange={(e) => setDraft((p) => ({ ...p, primaryColor: e.target.value }))}
              className={INPUT_CLS + ' flex-1 font-mono'} />
          </div>
        </Field>
        <Field label="Support email">
          <input data-testid="support-email-input" value={draft.supportEmail}
            onChange={(e) => setDraft((p) => ({ ...p, supportEmail: e.target.value }))}
            className={INPUT_CLS} />
        </Field>
        <Field label="Support phone">
          <input data-testid="support-phone-input" value={draft.supportPhone}
            onChange={(e) => setDraft((p) => ({ ...p, supportPhone: e.target.value }))}
            className={INPUT_CLS} />
        </Field>
      </div>

      {error && (
        <p data-testid="client-save-error" className="text-xs text-red-400">{error}</p>
      )}

      <div className="flex items-center gap-2 pt-1">
        <button
          data-testid="client-settings-save"
          disabled={saving || !dirty}
          onClick={() => onSave(buildChangedPatch())}
          className="flex items-center gap-1.5 px-3 py-2 bg-[var(--brand-primary)] text-white text-xs font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50"
        >
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
          Save changes
        </button>
        {!dirty && <span className="text-xs text-white/30">No unsaved changes</span>}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Branding section
// ─────────────────────────────────────────────────────────────────────────────

function ProductBrandsSection({
  config, onSave,
}: {
  config: ClientConfig;
  onSave: (productBrands: string[]) => Promise<{ ok: boolean; error?: string }>;
}) {
  const saved = config.branding.productBrands ?? [];
  const [editing, setEditing] = useState(false);
  const [draft, setDraft]     = useState(saved.join(', '));
  const [saving, setSaving]   = useState(false);
  const [error, setError]     = useState<string | null>(null);

  // Re-sync when the authoritative list arrives after a save.
  useEffect(() => { setDraft((config.branding.productBrands ?? []).join(', ')); }, [config.branding.productBrands]);

  const parse = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

  const save = async () => {
    setSaving(true); setError(null);
    const res = await onSave(parse(draft));
    setSaving(false);
    if (res.ok) setEditing(false);
    else setError(res.error ?? 'Save failed');
  };
  const cancel = () => { setDraft(saved.join(', ')); setError(null); setEditing(false); };

  if (!editing) {
    return (
      <div className="space-y-3 pt-2">
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0">
            <p className="text-white/40 text-xs mb-1">Brands</p>
            {saved.length ? (
              <div className="flex flex-wrap gap-1.5">
                {saved.map((b) => (
                  <span key={b} className="px-2 py-0.5 rounded-full text-xs bg-white/5 border border-white/10 text-white/80">{b}</span>
                ))}
              </div>
            ) : (
              <p className="text-white/30 text-xs">No product brands yet.</p>
            )}
          </div>
          <button onClick={() => setEditing(true)} className="flex items-center gap-1.5 text-xs text-white/40 hover:text-white transition-colors shrink-0">
            <Pencil className="w-3.5 h-3.5" />Edit
          </button>
        </div>
        <p className="text-xs text-white/30">
          Display name, colour &amp; support details live in <strong>Client settings</strong> (top); logo/wordmark/favicon in <strong>Brand Assets</strong>.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4 pt-2">
      <Field label="Product brands (comma-separated)">
        <input
          data-testid="product-brands-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className={INPUT_CLS}
        />
      </Field>
      {error && <p className="text-xs text-red-400">{error}</p>}
      <EditActions onSave={save} onCancel={cancel} saving={saving} />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Domains section — REAL persistence via PATCH { domains } (§A-DOMAIN)
// ─────────────────────────────────────────────────────────────────────────────

function DomainsSection({
  config, onSave,
}: {
  config: ClientConfig;
  onSave: (domains: string[]) => Promise<{ ok: boolean; error?: string }>;
}) {
  const canonical = `${config.slug}${TENANT_DOMAIN_SUFFIX}`;
  const saved = config.domains ?? [];
  const [list, setList]         = useState<string[]>(saved);
  const [newDomain, setNewDomain] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [saving, setSaving]     = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Re-sync when the authoritative (primary-first) set arrives after a save.
  useEffect(() => { setList(config.domains ?? []); }, [config.domains]);

  // Console host → env-correct "open" link (adds the `uat-` staging marker on a staging console).
  const [consoleHost, setConsoleHost] = useState('');
  useEffect(() => { setConsoleHost(window.location.host); }, []);

  // The saved primary is the first entry of the primary-first ordering.
  const primary = saved[0];

  const add = () => {
    const err = validateTenantDomain(newDomain);
    if (err) { setAddError(err); return; }
    const d = normalizeTenantDomain(newDomain);
    if (list.some((x) => x.toLowerCase() === d)) { setAddError('Domain is already in the list.'); return; }
    setList((p) => [...p, d]);
    setNewDomain('');
    setAddError(null);
  };

  const remove = (d: string) => {
    if (d.toLowerCase() === canonical.toLowerCase()) return; // canonical is not removable
    setList((p) => p.filter((x) => x !== d));
  };

  const sameSet = (a: string[], b: string[]) => {
    if (a.length !== b.length) return false;
    const sa = new Set(a.map((x) => x.toLowerCase()));
    return b.every((x) => sa.has(x.toLowerCase()));
  };
  const dirty = !sameSet(list, saved);

  const save = async () => {
    setSaving(true); setSaveError(null);
    const res = await onSave(list);
    setSaving(false);
    if (!res.ok) setSaveError(res.error ?? 'Save failed');
  };

  return (
    <div className="pt-2 space-y-3">
      <div className="space-y-2">
        {list.length === 0 && (
          <p className="text-xs text-white/40">
            No domains yet — the canonical <code className="font-mono">{canonical}</code> is provisioned on save.
          </p>
        )}
        {list.map((d) => {
          const isCanonical = d.toLowerCase() === canonical.toLowerCase();
          const isPrimary   = !!primary && d.toLowerCase() === primary.toLowerCase();
          return (
            <div key={d} className="flex items-center gap-3 px-4 py-2.5 rounded-xl bg-white/5 border border-white/5">
              <Globe className="w-4 h-4 text-white/40 shrink-0" />
              <a
                href={tenantSiteUrl(d, consoleHost)}
                target="_blank"
                rel="noopener noreferrer"
                title={`Open ${tenantSiteUrl(d, consoleHost).replace(/^https:\/\//, '')} (this console's environment)`}
                className="text-sm font-mono text-white/80 hover:text-sky-300 hover:underline flex-1 min-w-0 truncate inline-flex items-center gap-1"
              >
                {d}
                <ExternalLink className="w-3 h-3 shrink-0 text-white/40" />
              </a>
              {isPrimary && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-green-500/15 border border-green-500/30 text-green-400">
                  <Star className="w-3 h-3" />Primary
                </span>
              )}
              {isCanonical && (
                <span className="px-2 py-0.5 rounded-full text-xs bg-white/10 border border-white/10 text-white/40">Default</span>
              )}
              {!isCanonical && (
                <button onClick={() => remove(d)} className="text-white/30 hover:text-red-400 transition-colors" aria-label={`Remove ${d}`}>
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* Add a branded domain */}
      <div className="flex items-start gap-2">
        <div className="flex-1">
          <input
            value={newDomain}
            onChange={(e) => { setNewDomain(e.target.value.toLowerCase().replace(/[^a-z0-9.-]/g, '')); setAddError(null); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }}
            placeholder="brand.gifsy.in"
            className={INPUT_CLS + ' font-mono'}
          />
          {addError && (
            <p className="flex items-center gap-1 text-xs text-red-400 mt-1">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />{addError}
            </p>
          )}
        </div>
        <button onClick={add}
          className="flex items-center gap-1.5 px-3 py-2 bg-white/5 border border-white/10 text-white/70 text-xs font-medium rounded-lg hover:text-white transition-colors shrink-0">
          <Plus className="w-3.5 h-3.5" />Add
        </button>
      </div>

      <p className="text-xs text-white/30">
        Each domain must be a <code className="font-mono">*.gifsy.in</code> subdomain (non-reserved first label) and
        unique across all tenants. The canonical <code className="font-mono">{canonical}</code> is always kept; the
        first branded domain becomes the primary.
      </p>

      {saveError && (
        <p className="flex items-center gap-1 text-xs text-red-400">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />{saveError}
        </p>
      )}

      <div className="flex items-center gap-2">
        <button onClick={save} disabled={saving || !dirty}
          className="flex items-center gap-1.5 px-3 py-2 bg-[var(--brand-primary)] text-white text-xs font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50">
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}Save domains
        </button>
        {!dirty && <span className="text-xs text-white/30">No unsaved changes</span>}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Brand assets section — REAL uploads via POST clients/:slug/branding-asset
// ─────────────────────────────────────────────────────────────────────────────

function BrandAssetsSection({
  config, onUpload,
}: {
  config: ClientConfig;
  onUpload: (kind: BrandingAssetKind, file: File) => Promise<{ ok: boolean; url?: string; error?: string }>;
}) {
  return (
    <div className="pt-2 grid grid-cols-2 gap-3">
      {BRANDING_ASSET_META.map((slot) => (
        <AssetSlot
          key={slot.kind}
          meta={slot}
          url={(config.branding[BRANDING_ASSET_FIELD[slot.kind]] as string | undefined) ?? ''}
          onUpload={(file) => onUpload(slot.kind, file)}
        />
      ))}
    </div>
  );
}

function AssetSlot({
  meta, url, onUpload,
}: {
  meta: { kind: BrandingAssetKind; label: string; hint: string; dark?: boolean };
  url: string;
  onUpload: (file: File) => Promise<{ ok: boolean; url?: string; error?: string }>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading]       = useState(false);
  const [error, setError]               = useState<string | null>(null);
  const [previewError, setPreviewError] = useState(false);

  // A fresh URL might now load — reset the "broken image" state when it changes.
  useEffect(() => { setPreviewError(false); }, [url]);

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // let the same file be re-selected after an error
    if (!file) return;
    setUploading(true); setError(null); setPreviewError(false);
    const res = await onUpload(file);
    setUploading(false);
    if (!res.ok) setError(res.error ?? 'Upload failed');
  };

  return (
    <div className="rounded-xl border border-white/10 p-3 space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-white">{meta.label}</p>
        {url && !previewError && !error && <CheckCircle className="w-3.5 h-3.5 text-green-400" />}
      </div>

      {/* Preview — dark slot for the white wordmark so it's visible */}
      <div className={`h-20 rounded-lg flex items-center justify-center overflow-hidden border border-white/5 ${meta.dark ? 'bg-slate-900' : 'bg-white/5'}`}>
        {url && !previewError ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={url} alt={meta.label} className="max-h-full max-w-full object-contain" onError={() => setPreviewError(true)} />
        ) : url && previewError ? (
          <div className="text-center px-2">
            <ImageIcon className="w-5 h-5 text-amber-400 mx-auto" />
            <p className="text-[10px] text-amber-300 mt-1 leading-tight">Preview unavailable — URL saved</p>
          </div>
        ) : (
          <ImageIcon className="w-5 h-5 text-white/20" />
        )}
      </div>

      <p className="text-xs text-white/30">{meta.hint}</p>
      {url && <p className="text-[10px] text-white/30 font-mono truncate" title={url}>{url}</p>}
      {error && <p className="text-xs text-red-400">{error}</p>}

      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={onFile}
      />
      <button onClick={() => inputRef.current?.click()} disabled={uploading}
        className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 bg-white/5 border border-white/10 text-white/70 text-xs font-medium rounded-lg hover:text-white transition-colors disabled:opacity-50">
        {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
        {url ? 'Replace' : 'Upload'}
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Feature flags section
// ─────────────────────────────────────────────────────────────────────────────

// EDITABLE (D-1 #159). Each flag is a live toggle persisted via PATCH /api/gifsy/clients/:slug
// (GIFSY_ADMIN + tenancy:write). The backend MERGES one key at a time (never drops the others),
// and the parent folds the server's authoritative features blob back into local state — so the
// switch reflects only a write the runtime actually reads. A failed save leaves the switch as-is
// (parent state unchanged) and surfaces via the page-level error banner.
function FeatureFlagsSection({
  config,
  onSave,
  saving,
}: {
  config: ClientConfig;
  onSave: (patch: ClientPatchBody) => Promise<{ ok: boolean; error?: string }>;
  saving: boolean;
}) {
  const [pendingKey, setPendingKey] = useState<FeatureKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Switching scratchOnly ON blocks this brand's staff on every non-scratch screen AND API (ScratchOnlyGuard) —
  // ask first. Switching it OFF, and every other flag, saves at once as before.
  const [confirmScratchOnly, setConfirmScratchOnly] = useState(false);
  const [confirmSpinOnly, setConfirmSpinOnly] = useState(false);

  const toggle = async (key: FeatureKey, next: boolean) => {
    if (saving) return;
    setPendingKey(key);
    setError(null);
    try {
      const res = await onSave({ features: { [key]: next } });
      // M1: show the server's reason when it gave one (e.g. Sales Import can't be switched on in this environment).
      if (!res.ok) {
        setError(
          res.error && res.error !== 'Save failed'
            ? `Couldn't update "${FEATURE_META[key].label}": ${res.error}`
            : `Couldn't update "${FEATURE_META[key].label}". Nothing was changed — please try again.`,
        );
      }
    } finally {
      setPendingKey(null);
    }
  };

  return (
    <div className="pt-2 space-y-2">
      {FEATURE_KEYS.filter((key) => !SCRATCH_SUB_FEATURE_KEYS.includes(key) || config.features.scratchCards === true).map((key) => {
        const enabled   = (config.features as unknown as Record<string, unknown>)[key] === true;
        const meta      = FEATURE_META[key];
        const isPending = pendingKey === key;
        const isScratchSub = SCRATCH_SUB_FEATURE_KEYS.includes(key);
        return (
          <div
            key={key}
            data-testid={isScratchSub ? `scratch-sub-switch-${key}` : undefined}
            className={`flex items-center gap-4 px-4 py-3 rounded-xl bg-white/5 border border-white/5 ${isScratchSub ? 'ml-6' : ''}`}
          >
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-white">{meta.label}</p>
              <p className="text-xs text-white/40 mt-0.5">{meta.description}</p>
            </div>
            {isPending && <span className="text-xs text-white/40 shrink-0">Saving…</span>}
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={`${enabled ? 'Disable' : 'Enable'} ${meta.label}`}
              aria-busy={isPending}
              disabled={saving}
              onClick={() => {
                if (key === 'scratchOnly' && !enabled) setConfirmScratchOnly(true);
                else if (key === 'spinOnly' && !enabled) setConfirmSpinOnly(true);
                else void toggle(key, !enabled);
              }}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                enabled ? 'bg-green-500/80' : 'bg-white/15'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  enabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        );
      })}

      <Modal
        open={confirmScratchOnly}
        onOpenChange={(open) => { if (!open) setConfirmScratchOnly(false); }}
        title="Turn on scratch-only?"
        description={`Tenant: ${config.internalName}`}
      >
        <div data-testid="scratch-only-confirm" className="space-y-4">
          <p className="text-sm text-gray-700">{SCRATCH_ONLY_CONFIRM_TEXT}</p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmScratchOnly(false)}
              className="px-4 py-2 rounded-lg text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setConfirmScratchOnly(false);
                void toggle('scratchOnly', true);
              }}
              className="px-4 py-2 rounded-lg text-sm font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50"
            >
              Turn on scratch-only
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={confirmSpinOnly}
        onOpenChange={(open) => { if (!open) setConfirmSpinOnly(false); }}
        title="Turn on wheel-only?"
        description={`Tenant: ${config.internalName}`}
      >
        <div data-testid="spin-only-confirm" className="space-y-4">
          <p className="text-sm text-gray-700">{SPIN_ONLY_CONFIRM_TEXT}</p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmSpinOnly(false)}
              className="px-4 py-2 rounded-lg text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setConfirmSpinOnly(false);
                void toggle('spinOnly', true);
              }}
              className="px-4 py-2 rounded-lg text-sm font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50"
            >
              Turn on wheel-only
            </button>
          </div>
        </div>
      </Modal>

      {error && (
        <p data-testid="feature-flags-error" role="alert" className="text-xs text-red-400 pt-1 px-1">
          {error}
        </p>
      )}

      <p className="text-xs text-white/30 pt-1 px-1">
        Changes save immediately and apply to this tenant only. Other tenants are unaffected.
      </p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared live switch row (immediate save) — used by Behaviour flags + Partner app tabs
// ─────────────────────────────────────────────────────────────────────────────

function LiveSwitchRow({
  label, description, enabled, pending, disabled, onToggle, testId, note,
}: {
  label: string;
  description: string;
  enabled: boolean;
  pending: boolean;
  disabled: boolean;
  onToggle: () => void;
  testId?: string;
  /** Optional amber line under the description (e.g. a default-ON flag that is switched off). */
  note?: string;
}) {
  return (
    <div data-testid={testId} className="flex items-center gap-4 px-4 py-3 rounded-xl bg-white/5 border border-white/5">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-white">{label}</p>
        <p className="text-xs text-white/40 mt-0.5">{description}</p>
        {note && <p data-testid={testId ? `${testId}-note` : undefined} className="text-xs text-amber-300 mt-1">{note}</p>}
      </div>
      {pending && <span className="text-xs text-white/40 shrink-0">Saving…</span>}
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={label}
        aria-busy={pending}
        disabled={disabled}
        onClick={onToggle}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
          enabled ? 'bg-green-500/80' : 'bg-white/15'
        }`}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
            enabled ? 'translate-x-6' : 'translate-x-1'
          }`}
        />
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Behaviour flags section (B2) — runtime flags that are NOT console modules
// ─────────────────────────────────────────────────────────────────────────────

// outletMasterGeo / soDeclarationKyc / allowPayoutWithoutPan / gifsyRejectFastTrack / requireLocation are deliberately excluded from FeatureKey (they change how an
// existing flow behaves rather than switching a module on), so they get their own section. Same
// REAL persistence as the module toggles: PATCH { features: { <key>: bool } } — the backend merges
// one key at a time (every other stored flag survives). A failed save leaves the switch unchanged.
function BehaviourFlagsSection({
  config, onSave, saving,
}: {
  config: ClientConfig;
  onSave: (patch: ClientPatchBody) => Promise<boolean>;
  saving: boolean;
}) {
  const [pendingKey, setPendingKey] = useState<BehaviourFlagKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A flag with `confirmOn` meta asks before switching ON (never before switching OFF).
  const [confirmKey, setConfirmKey] = useState<BehaviourFlagKey | null>(null);
  // The value the open confirm switches TO (ON → confirmOn copy; OFF → confirmOff copy, e.g. requireLocation).
  const [confirmNext, setConfirmNext] = useState(true);

  const save = async (key: BehaviourFlagKey, next: boolean) => {
    if (saving) return;
    setPendingKey(key);
    setError(null);
    try {
      const ok = await onSave({ features: { [key]: next } });
      if (!ok) setError(`Couldn't update "${BEHAVIOUR_FLAG_META[key].label}". Nothing was changed — please try again.`);
    } finally {
      setPendingKey(null);
    }
  };

  const toggle = async (key: BehaviourFlagKey, next: boolean) => {
    if (saving) return;
    const meta = BEHAVIOUR_FLAG_META[key];
    if (next ? meta.confirmOn : meta.confirmOff) {
      setConfirmNext(next);
      setConfirmKey(key);
      return;
    }
    await save(key, next);
  };

  return (
    <div className="pt-2 space-y-2">
      <p className="text-xs text-white/40 px-1">
        These change how an existing flow behaves for this tenant. Each is OFF unless switched on here — except
        &ldquo;Require location&rdquo;, which is ON unless switched off (emergency off).
      </p>
      {BEHAVIOUR_FLAG_KEYS.map((key) => {
        // requireLocation: ON unless an explicit false is stored (shared isLocationRequired); switching it OFF
        // PATCHes an explicit `false`, switching it back ON PATCHes `true`.
        const enabled = isBehaviourFlagOn(key, config.features);
        const meta = BEHAVIOUR_FLAG_META[key];
        return (
          <LiveSwitchRow
            key={key}
            testId={`behaviour-flag-${key}`}
            label={meta.label}
            description={meta.description}
            note={meta.offNote && !enabled ? meta.offNote : undefined}
            enabled={enabled}
            pending={pendingKey === key}
            disabled={saving}
            onToggle={() => toggle(key, !enabled)}
          />
        );
      })}
      {error && (
        <p data-testid="behaviour-flags-error" role="alert" className="text-xs text-red-400 pt-1 px-1">{error}</p>
      )}
      <p className="text-xs text-white/30 pt-1 px-1">
        Changes save immediately and apply to this tenant only. Other tenants are unaffected.
      </p>
      <BehaviourFlagConfirm
        flagKey={confirmKey}
        next={confirmNext}
        tenantLabel={`Tenant: ${config.internalName}`}
        tenantName={config.internalName}
        busy={saving}
        onCancel={() => setConfirmKey(null)}
        onConfirm={(key, next) => {
          setConfirmKey(null);
          void save(key, next);
        }}
      />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Partner app tabs section (B3) — features.partnerApp
// ─────────────────────────────────────────────────────────────────────────────

type PartnerAppKey = keyof FeatureFlags['partnerApp'];

// Every key is shown with its EFFECTIVE value (the backend detail resolves an unset key to the
// partner shell's runtime default). Only keys the partner app actually READS are switchable —
// today that is `showLeaderboard` (the Ranking / Leaderboard nav entry + page gate). The other four
// are stored but no partner screen reads them (the Wallet tab follows the Wallet Module flag, the
// Activations/Targets entries are always shown), so they are displayed read-only rather than offered
// as switches that would change nothing. A switch saves ONLY its own key (nested deep-merge server-side).
const PARTNER_APP_META: Record<PartnerAppKey, { label: string; description: string; live: boolean }> = {
  showLeaderboard: { label: 'Leaderboard / Ranking tab', description: 'Shows the Ranking tab (mobile) and Leaderboard entry (desktop) in the partner app, ranked by the primary KPI.', live: true },
  showSchemes:     { label: 'Schemes tab',  description: 'Stored only — the partner app does not read this today (the Activations entry is always shown).', live: false },
  showInvoices:    { label: 'Invoices tab', description: 'Stored only — the partner app does not read this today.', live: false },
  showWallet:      { label: 'Wallet tab',   description: 'Stored only — the Wallet tab follows the Wallet Module flag above.', live: false },
  showTeam:        { label: 'Team tab',     description: 'Stored only — the partner app does not read this today.', live: false },
};

const PARTNER_APP_KEYS = Object.keys(PARTNER_APP_META) as PartnerAppKey[];

function PartnerAppTabsSection({
  config, onSave, saving,
}: {
  config: ClientConfig;
  onSave: (patch: ClientPatchBody) => Promise<boolean>;
  saving: boolean;
}) {
  const [pendingKey, setPendingKey] = useState<PartnerAppKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pa = config.features.partnerApp;

  const toggle = async (key: PartnerAppKey, next: boolean) => {
    if (saving) return;
    setPendingKey(key);
    setError(null);
    try {
      const ok = await onSave({ features: { partnerApp: { [key]: next } } });
      if (!ok) setError(`Couldn't update "${PARTNER_APP_META[key].label}". Nothing was changed — please try again.`);
    } finally {
      setPendingKey(null);
    }
  };

  return (
    <div className="pt-2 space-y-2">
      {PARTNER_APP_KEYS.filter((k) => PARTNER_APP_META[k].live).map((key) => {
        const enabled = pa?.[key] === true;
        return (
          <LiveSwitchRow
            key={key}
            testId={`partner-app-${key}`}
            label={PARTNER_APP_META[key].label}
            description={PARTNER_APP_META[key].description}
            enabled={enabled}
            pending={pendingKey === key}
            disabled={saving}
            onToggle={() => toggle(key, !enabled)}
          />
        );
      })}
      <div className="grid grid-cols-2 gap-2 pt-1">
        {PARTNER_APP_KEYS.filter((k) => !PARTNER_APP_META[k].live).map((key) => (
          <div key={key} data-testid={`partner-app-${key}`} className="px-3 py-2 rounded-lg bg-white/[0.03] border border-white/5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-white/60">{PARTNER_APP_META[key].label}</span>
              <span className="text-xs font-mono text-white/50">{pa?.[key] ? 'On' : 'Off'}</span>
            </div>
            <p className="text-[11px] text-white/30 mt-0.5">{PARTNER_APP_META[key].description}</p>
          </div>
        ))}
      </div>
      {error && (
        <p data-testid="partner-app-error" role="alert" className="text-xs text-red-400 pt-1 px-1">{error}</p>
      )}
      <p className="text-xs text-white/30 pt-1 px-1">
        Values shown are the effective ones (defaults when never set). Changes save immediately for this tenant only.
      </p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Partner classes section
// ─────────────────────────────────────────────────────────────────────────────

function PartnerClassesSection({ config }: { config: ClientConfig }) {
  return (
    <div className="pt-2 space-y-2">
      {config.partnerClasses.sort((a, b) => a.order - b.order).map((cls) => (
        <div key={cls.key} className="flex items-center gap-3 px-4 py-3 rounded-xl bg-white/5 border border-white/5">
          <div className="w-7 h-7 rounded-lg shrink-0" style={{ backgroundColor: cls.color }} />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-white">{cls.displayName}</p>
            <p className="text-xs text-white/40 font-mono">{cls.key} · tier {cls.order}</p>
          </div>
          <span className="text-xs text-white/30 font-mono">{cls.color}</span>
        </div>
      ))}
      <p className="text-xs text-white/30 pt-1 px-1">Partner class editing coming in Phase 2.</p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Approval hierarchy section
// ─────────────────────────────────────────────────────────────────────────────

function HierarchySection({ config }: { config: ClientConfig }) {
  const { levels, requireGifsyFinalApproval } = config.approvalHierarchy;

  return (
    <div className="pt-2 space-y-2">
      {levels.map((lvl) => (
        <div key={lvl.roleKey} className="px-4 py-3 rounded-xl bg-white/5 border border-white/5">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-bold text-white/60 bg-white/10 px-2 py-0.5 rounded font-mono">{lvl.roleKey}</span>
            <span className="text-sm font-semibold text-white">{lvl.displayName}</span>
            <span className="text-xs text-white/30">({lvl.shortName})</span>
          </div>
          <div className="flex flex-wrap gap-2">
            <FlagChip label="Initiate KYC"    on={lvl.canInitiateKyc} />
            <FlagChip label="Approve KYC"     on={lvl.canApproveKyc} />
            <FlagChip label="View all outlets" on={lvl.canViewAllOutlets} />
          </div>
        </div>
      ))}
      <div className="px-4 py-3 rounded-xl bg-white/5 border border-white/5 flex items-center justify-between">
        <span className="text-sm text-white/70">Gifsy final approval required</span>
        <span className={requireGifsyFinalApproval ? 'text-green-400 text-xs font-medium' : 'text-white/30 text-xs'}>
          {requireGifsyFinalApproval ? 'Yes' : 'No'}
        </span>
      </div>
      <p className="text-xs text-white/30 pt-1 px-1">Hierarchy editing coming in Phase 2.</p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Notifications section
// ─────────────────────────────────────────────────────────────────────────────

function NotificationsSection({
  config, onSave, onDirtyChange,
}: {
  config: ClientConfig;
  onSave: (n: Pick<ClientConfig['notifications'], 'whatsappSenderId' | 'smsSenderId'>) => Promise<{ ok: boolean; error?: string }>;
  /** true while the sender-ID edit form differs from the saved values (drives the section's
   *  "Unsaved changes" marker + the leave-page guard). */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft]     = useState(config.notifications);
  const [saving, setSaving]   = useState(false);
  const [error, setError]     = useState<string | null>(null);

  // Re-sync the draft when the config changes underneath us (after a save merges).
  useEffect(() => { setDraft(config.notifications); }, [config.notifications]);

  const dirty = editing && (
    draft.whatsappSenderId !== config.notifications.whatsappSenderId ||
    draft.smsSenderId !== config.notifications.smsSenderId
  );
  const onDirtyRef = useRef(onDirtyChange);
  useEffect(() => { onDirtyRef.current = onDirtyChange; }, [onDirtyChange]);
  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => { onDirtyRef.current?.(false); }, []);

  // Sender IDs only. The legacy `templateIds` are NOT sent: no sender reads them (verified
  // 2026-11-28 — only the Gifsy client detail/PATCH echo them), so they are read-only below and
  // the server's deep-merge leaves the stored values untouched when the key is omitted.
  const save = async () => {
    setSaving(true);
    setError(null);
    const res = await onSave({
      whatsappSenderId: draft.whatsappSenderId,
      smsSenderId:      draft.smsSenderId,
    });
    setSaving(false);
    if (res.ok) setEditing(false);
    else setError(res.error ?? 'Save failed');
  };
  const cancel = () => { setDraft(config.notifications); setError(null); setEditing(false); };

  const legacyTemplateIds = (
    <div data-testid="legacy-template-ids" className="space-y-2">
      <p className="text-xs font-medium text-white/50 pt-1">Template IDs (legacy)</p>
      <p className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
        Legacy — not used for sending. Use Notification templates below.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {(Object.entries(config.notifications.templateIds) as [string, string][]).map(([k, v]) => (
          <InfoRow key={k} label={camelToLabel(k)} value={v} mono />
        ))}
      </div>
    </div>
  );

  if (!editing) {
    return (
      <div className="pt-2 space-y-3">
        <div className="flex items-center justify-between">
          <div className="grid grid-cols-2 gap-3 flex-1 text-xs">
            <InfoRow label="WA Sender ID"  value={config.notifications.whatsappSenderId} />
            <InfoRow label="SMS Sender ID" value={config.notifications.smsSenderId} />
            <InfoRow label="MSG91 Auth Key" value="••••••••••••••••  (server-side only)" />
          </div>
          <button onClick={() => setEditing(true)} className="ml-4 flex items-center gap-1.5 text-xs text-white/40 hover:text-white transition-colors">
            <Pencil className="w-3.5 h-3.5" />Edit
          </button>
        </div>
        {legacyTemplateIds}
      </div>
    );
  }

  return (
    <div className="pt-2 space-y-4">
      <div className="bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2 text-xs text-amber-300">
        The MSG91 Auth Key is stored via environment variables server-side and cannot be edited here.
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="WA Sender ID">
          <input value={draft.whatsappSenderId} onChange={(e) => setDraft((p) => ({ ...p, whatsappSenderId: e.target.value }))}
            className={INPUT_CLS} />
        </Field>
        <Field label="SMS Sender ID">
          <input value={draft.smsSenderId} onChange={(e) => setDraft((p) => ({ ...p, smsSenderId: e.target.value }))}
            className={INPUT_CLS} />
        </Field>
      </div>

      {legacyTemplateIds}
      {error && <p className="text-xs text-red-400">{error}</p>}
      <EditActions onSave={save} onCancel={cancel} saving={saving} />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Invoicing section
// ─────────────────────────────────────────────────────────────────────────────

// READ-ONLY. Invoicing identity is PLATFORM-FIXED (self-bill by Tech Gifsy Solutions
// Ltd) — there is no per-tenant invoicing store, and the invoice-number format is
// hardcoded server-side (`TGSL-VIS-…`). Display the platform values from the shared
// PLATFORM_INVOICING constant so nothing here can flash a fake "Saved".
function InvoicingSection() {
  return (
    <div className="pt-2 space-y-3">
      <div className="bg-blue-500/10 border border-blue-500/20 rounded-lg px-3 py-2 text-xs text-blue-300">
        Invoicing identity is platform-managed (self-bill by <strong>Tech Gifsy Solutions Ltd</strong>). It is the same for every tenant and cannot be edited here.
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <InfoRow label="Seller legal name" value={PLATFORM_INVOICING.legalName} />
        <InfoRow label="GSTIN"             value={PLATFORM_INVOICING.gstin} mono />
        <InfoRow label="PAN"               value={PLATFORM_INVOICING.pan} mono />
        <InfoRow label="State"             value={PLATFORM_INVOICING.state} />
        <InfoRow label="SAC code"          value={PLATFORM_INVOICING.sacCode} mono />
        <InfoRow label="Invoice number"    value={PLATFORM_INVOICING.numberFormat} mono />
        <div className="col-span-2">
          <InfoRow label="Registered address" value={PLATFORM_INVOICING.address} />
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Wallet settings — REAL money-path config, self-fetched from
// GET /api/gifsy/clients/:slug/wallet-settings and saved via PUT the same.
// conversionRate / points-expiry / redemption ₹ floors write to the same per-tenant
// stores the money path enforces. A BLANK conversion rate is treated as invalid
// (never coerced to 0 — a 0 rate is a divide-by-zero in redemption math).
// ─────────────────────────────────────────────────────────────────────────────

interface WalletSettings {
  conversionRate: number;
  pointsExpiryDays: number | null;
  minBankTransferAmount: number;
  minVoucherFreeAmount: number;
}

function WalletSettingsSection({ slug }: { slug: string }) {
  const [loading, setLoading]   = useState(true);
  const [loadError, setLoadErr] = useState<string | null>(null);
  const [saving, setSaving]     = useState(false);
  const [saveError, setSaveErr] = useState<string | null>(null);
  const [saved, setSaved]       = useState(false);

  // Server snapshot (authoritative). Draft fields are STRINGS so a blank input is
  // distinguishable from 0 (and never silently coerced to 0).
  const [server, setServer]     = useState<WalletSettings | null>(null);
  const [rate, setRate]         = useState('');
  const [expiry, setExpiry]     = useState('');
  const [minBank, setMinBank]   = useState('');
  const [minVoucher, setMinV]   = useState('');

  const hydrate = useCallback((w: WalletSettings) => {
    setServer(w);
    setRate(String(w.conversionRate));
    setExpiry(w.pointsExpiryDays == null ? '' : String(w.pointsExpiryDays));
    setMinBank(String(w.minBankTransferAmount));
    setMinV(String(w.minVoucherFreeAmount));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setLoadErr(null);
    fetch(`/api/gifsy/clients/${slug}/wallet-settings`, {
      headers: { Authorization: `Bearer ${getToken() ?? ''}` },
    })
      .then(async (r) => {
        const j = await r.json().catch(() => null);
        if (!r.ok || !j?.success) throw new Error(j?.error || j?.message || 'Failed to load');
        return j.data as WalletSettings;
      })
      .then((w) => { if (!cancelled) hydrate(w); })
      .catch((e) => { if (!cancelled) setLoadErr(e instanceof Error ? e.message : 'Could not load wallet settings'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [slug, hydrate]);

  const flash = () => { setSaved(true); setTimeout(() => setSaved(false), 2500); };

  const save = async () => {
    setSaveErr(null);

    // Conversion rate — BLANK is invalid (must not become 0). Enforce the same
    // money-path bounds the backend does so the error is caught before the round-trip.
    const rateTrim = rate.trim();
    if (rateTrim === '') { setSaveErr('Enter a conversion rate (1 = 1 point → ₹1).'); return; }
    const rateNum = Number(rateTrim);
    if (!Number.isFinite(rateNum) || rateNum < 0.005 || rateNum > 100000) {
      setSaveErr('Conversion rate must be a number between 0.005 and 100000.'); return;
    }

    // Points expiry — blank = never expire (null); otherwise a positive integer.
    const expiryTrim = expiry.trim();
    let expiryVal: number | null;
    if (expiryTrim === '') {
      expiryVal = null;
    } else {
      const n = Number(expiryTrim);
      if (!Number.isInteger(n) || n < 1) { setSaveErr('Points expiry must be a whole number of days ≥ 1, or blank for never.'); return; }
      expiryVal = n;
    }

    // ₹ floors — non-negative numbers (blank = 0 is acceptable for a floor).
    const bankNum = Number(minBank.trim() === '' ? '0' : minBank.trim());
    const vNum    = Number(minVoucher.trim() === '' ? '0' : minVoucher.trim());
    if (!Number.isFinite(bankNum) || bankNum < 0) { setSaveErr('Minimum bank/DBT amount must be a non-negative number.'); return; }
    if (!Number.isFinite(vNum) || vNum < 0)       { setSaveErr('Minimum voucher amount must be a non-negative number.'); return; }

    setSaving(true);
    try {
      const res = await fetch(`/api/gifsy/clients/${slug}/wallet-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() ?? ''}` },
        body: JSON.stringify({
          conversionRate: rateNum,
          pointsExpiryDays: expiryVal,
          minBankTransferAmount: bankNum,
          minVoucherFreeAmount: vNum,
        }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.success) { setSaveErr(j?.error || j?.message || `Save failed (HTTP ${res.status})`); return; }
      hydrate(j.data as WalletSettings); // reflect the authoritative (snapped) values
      flash();
    } catch {
      setSaveErr('Network error — please try again.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-white/40 text-sm">
        <Loader2 className="w-4 h-4 animate-spin" />Loading wallet settings…
      </div>
    );
  }
  if (loadError || !server) {
    return <p className="py-4 text-xs text-red-400">{loadError ?? 'Could not load wallet settings.'}</p>;
  }

  const dirty =
    rate.trim() !== String(server.conversionRate) ||
    (expiry.trim() === '' ? server.pointsExpiryDays != null : expiry.trim() !== String(server.pointsExpiryDays ?? '')) ||
    minBank.trim() !== String(server.minBankTransferAmount) ||
    minVoucher.trim() !== String(server.minVoucherFreeAmount);

  return (
    <div className="pt-2 space-y-4">
      <div className="bg-blue-500/10 border border-blue-500/20 rounded-lg px-3 py-2 text-xs text-blue-300">
        These are the tenant&apos;s <strong>live</strong> money-path settings. The conversion rate is enforced on every redemption (orders freeze the rate at order time).
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Points → ₹ conversion rate">
          <input
            data-testid="wallet-conversion-rate"
            type="number" step="0.005" min={0.005}
            value={rate}
            onChange={(e) => setRate(e.target.value)}
            className={INPUT_CLS}
            placeholder="1 = 1 point → ₹1"
          />
        </Field>
        <Field label="Points expiry (days, blank = never)">
          <input
            data-testid="wallet-points-expiry"
            type="number" min={1}
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            className={INPUT_CLS}
            placeholder="Never"
          />
        </Field>
        <Field label="Min bank / DBT transfer (₹)">
          <input
            data-testid="wallet-min-bank"
            type="number" min={0}
            value={minBank}
            onChange={(e) => setMinBank(e.target.value)}
            className={INPUT_CLS}
          />
        </Field>
        <Field label="Min voucher redemption (₹)">
          <input
            data-testid="wallet-min-voucher"
            type="number" min={0}
            value={minVoucher}
            onChange={(e) => setMinV(e.target.value)}
            className={INPUT_CLS}
          />
        </Field>
      </div>

      {saveError && <p data-testid="wallet-save-error" className="text-xs text-red-400">{saveError}</p>}

      <div className="flex items-center gap-2 pt-1">
        <button
          data-testid="wallet-settings-save"
          disabled={saving || !dirty}
          onClick={save}
          className="flex items-center gap-1.5 px-3 py-2 bg-[var(--brand-primary)] text-white text-xs font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50"
        >
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
          Save wallet settings
        </button>
        {saved && (
          <span className="flex items-center gap-1.5 text-xs text-green-400">
            <CheckCircle className="w-3.5 h-3.5" />Saved
          </span>
        )}
        {!dirty && !saved && <span className="text-xs text-white/30">No unsaved changes</span>}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared micro-components
// ─────────────────────────────────────────────────────────────────────────────

const INPUT_CLS =
  'w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder:text-white/30 focus:outline-none focus:border-white/30';

function Field({ label, children, className = '' }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label className="block text-xs text-white/50 mb-1.5">{label}</label>
      {children}
    </div>
  );
}

function InfoRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <p className="text-white/40 text-xs mb-0.5">{label}</p>
      <p className={`text-white/80 text-xs ${mono ? 'font-mono' : ''}`}>{value}</p>
    </div>
  );
}

function FlagChip({ label, on }: { label: string; on: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border ${
      on
        ? 'bg-green-500/15 border-green-500/30 text-green-400'
        : 'bg-white/5 border-white/10 text-white/30'
    }`}>
      {on ? <CheckCircle className="w-3 h-3" /> : <X className="w-3 h-3" />}
      {label}
    </span>
  );
}

function EditActions({ onSave, onCancel, saving = false }: { onSave: () => void; onCancel: () => void; saving?: boolean }) {
  return (
    <div className="flex items-center gap-2 pt-2">
      <button onClick={onSave} disabled={saving}
        className="flex items-center gap-1.5 px-3 py-2 bg-[var(--brand-primary)] text-white text-xs font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50">
        {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}Save
      </button>
      <button onClick={onCancel} disabled={saving}
        className="flex items-center gap-1.5 px-3 py-2 bg-white/5 border border-white/10 text-white/60 text-xs font-medium rounded-lg hover:text-white transition-colors disabled:opacity-50">
        <X className="w-3.5 h-3.5" />Cancel
      </button>
    </div>
  );
}

function camelToLabel(key: string): string {
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (s) => s.toUpperCase());
}
