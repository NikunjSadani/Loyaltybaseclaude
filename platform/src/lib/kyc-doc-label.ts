/**
 * Display label for a KYC document.
 *
 * Imported (e.g. Bajaj-migrated) documents all carry documentType OTHER, with the
 * meaningful name in `metadata.label` ("Counter photo", "Voter ID card"). For type OTHER
 * the label is `metadata.label` ONLY when it is a non-blank string; in every other case
 * (any non-OTHER type, or an OTHER doc without a usable metadata.label — e.g. every
 * existing Deoleo document) the caller's pre-existing label is returned unchanged, so
 * those pages render exactly what they rendered before. fileName is deliberately NOT used.
 */

import {
  GOV_REG_FIELD_LABELS,
  GOV_REG_LABELS,
  GOV_REG_META_NAME,
  GOV_REG_META_NUMBER,
  govRegDisplayLabel,
  isGovRegType,
  isNonGstGovRegType,
  type GovRegistrationDocType,
  type GovRegistrationSummary,
} from './gov-registration';

export interface LabelableKycDoc {
  documentType: string;
  metadata?: unknown;
}

/** metadata.label when it is a non-blank string (trimmed), else null. */
export function metadataLabel(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const label = (metadata as Record<string, unknown>).label;
  if (typeof label !== 'string') return null;
  const trimmed = label.trim();
  return trimmed || null;
}

/**
 * The label to show for a KYC document: for OTHER with a non-blank metadata.label, that label;
 * otherwise exactly `baseLabel(documentType)` (the page's existing label).
 */
export function kycDocDisplayLabel(
  d: LabelableKycDoc,
  baseLabel: (documentType: string) => string,
): string {
  if (d.documentType === 'OTHER') {
    const fromMeta = metadataLabel(d.metadata);
    if (fromMeta) return fromMeta;
  }
  // Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md §8.2): the five GOVREG_* types (flag-ON tenants
  // only) → "FSSAI License" / … / "Others — <name>". GST_CERTIFICATE and every pre-existing type keep baseLabel.
  if (isNonGstGovRegType(d.documentType)) {
    return govRegDisplayLabel(d.documentType as GovRegistrationDocType, metadataString(d.metadata, GOV_REG_META_NAME));
  }
  return baseLabel(d.documentType);
}

/** A non-blank string metadata value (trimmed), else null. */
function metadataString(metadata: unknown, key: string): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const v = (metadata as Record<string, unknown>)[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** The registration number stored on a GOVREG_* document row (already masked by the server for masked readers). */
export function govRegDocNumber(d: LabelableKycDoc): string | null {
  if (!isNonGstGovRegType(d.documentType)) return null;
  return metadataString(d.metadata, GOV_REG_META_NUMBER);
}

/* ─── Government Registration Document — review-screen labels (KYC-GOV-REGISTRATION-DESIGN.md §8.2) ───────────────
 * Driven ONLY by the server's `govRegistration` key, which is present iff the record's tenant has
 * `kycGovRegistrationDoc` ON. Key absent (every flag-OFF tenant, incl. Deoleo) → callers render exactly as today. */

/** The `govRegistration` summary the server adds to `GET /kyc/:id` / review-queue entries (flag ON only). */
export type GovRegistrationView = Pick<
  GovRegistrationSummary,
  'type' | 'label' | 'number' | 'name' | 'isGst' | 'inherited' | 'invoiceGstinSource'
>;

/** Narrow an unknown API value to a summary (null when absent / malformed → today's rendering). */
export function parseGovRegistration(v: unknown): GovRegistrationView | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x : null);
  const src = o.invoiceGstinSource;
  return {
    type: isGovRegType(o.type) ? o.type : null,
    label: str(o.label),
    number: str(o.number),
    name: str(o.name),
    isGst: o.isGst === true,
    inherited: o.inherited === true,
    invoiceGstinSource: src === 'OWN' || src === 'GROUP' ? src : 'NONE',
  };
}

/**
 * Field-verification label: with a summary, GST_DOCUMENT → "Government Registration Document" and GST_VALIDATION →
 * "PAN Check" when the document is not a GST Certificate (incl. legacy type null), else "GST Validation". Without a
 * summary → `fallback` (the page's existing label) — byte-identical for flag-OFF tenants.
 */
export function govRegFieldLabel(fieldKey: string, gr: GovRegistrationView | null | undefined, fallback: string): string {
  if (!gr) return fallback;
  if (fieldKey === 'GST_DOCUMENT') return GOV_REG_FIELD_LABELS.GST_DOCUMENT;
  if (fieldKey === 'GST_VALIDATION') return gr.isGst ? fallback : GOV_REG_FIELD_LABELS.PAN_CHECK;
  return fallback;
}

/** "<label> · <number>" ("Others — name · number"; number omitted when none); null for legacy / no summary. */
export function govRegSubline(gr: GovRegistrationView | null | undefined): string | null {
  if (!gr || !gr.type) return null;
  const label = gr.label ?? GOV_REG_LABELS[gr.type];
  return gr.number ? `${label} · ${gr.number}` : label;
}

/**
 * Gifsy "Tax & Registration" GST-registration-type control (§8.2 + §14-4). Returns:
 *  - 'REQUIRES_UNREGISTERED' — the outlet has NO effective GSTIN of its own and is not invoiced on a group GSTIN:
 *    the server refuses any other type on save and blocks approval (§6.5). NOT force-locked — the page shows the
 *    server's message and blocks Save / Approve until Unregistered is picked;
 *  - 'GROUP' — invoiced on the group's GSTIN (§9): the existing group lock governs + "Invoices use the group's GSTIN";
 *  - 'EDITABLE' — an effective GSTIN is present (the reviewer must be able to pick Regular / Composition, §14-4),
 *    or no summary (flag OFF → today's behaviour).
 */
export type GovRegRegistrationControl = 'EDITABLE' | 'REQUIRES_UNREGISTERED' | 'GROUP';
export function govRegRegistrationControl(gr: GovRegistrationView | null | undefined): GovRegRegistrationControl {
  if (!gr) return 'EDITABLE';
  if (gr.invoiceGstinSource === 'GROUP') return 'GROUP';
  if (govRegHasOwnGstin(gr)) return 'EDITABLE';
  return 'REQUIRES_UNREGISTERED';
}

/** The outlet's own effective GSTIN is present (a GST Certificate with a number; masked numbers still count). */
export function govRegHasOwnGstin(gr: GovRegistrationView | null | undefined): boolean {
  return !!gr && gr.isGst && !!gr.number;
}

/**
 * Un-assumed GIFSY operator (platform context): the stored user is GIFSY_ADMIN / GIFSY_STAFF and no tenant is assumed
 * (the `assumedBrand` hint). Client-side session hints only — the server stays authoritative; this just tells the
 * operator to assume the client before using a tenant-scoped screen (Owner Groups).
 */
export function isUnassumedGifsy(user: { role?: string | null } | null | undefined, assumedBrand: string | null): boolean {
  const role = user?.role ?? null;
  return (role === 'GIFSY_ADMIN' || role === 'GIFSY_STAFF') && !assumedBrand;
}

/** Read the un-assumed-GIFSY signal from storage (never throws; storage blocked → false). */
export function readUnassumedGifsy(
  getUser: () => { role?: string | null } | null,
  getBrand: () => string | null,
): boolean {
  try {
    return isUnassumedGifsy(getUser(), getBrand());
  } catch {
    return false;
  }
}
