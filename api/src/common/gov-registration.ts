/**
 * KYC Government Registration Document — the shared, PURE contract (KYC-GOV-REGISTRATION-DESIGN.md §4.1).
 *
 * Step 0 — FROZEN: every lane imports from here, none edits. Mirrored string-for-string in
 * `platform/src/lib/gov-registration.ts` (a parity spec asserts the two lists match). String literals only — no
 * `@prisma/client` import, so the frontend mirror stays a copy and this file stays usable from any layer.
 *
 * Per-tenant flag `clients.features.kycGovRegistrationDoc` (ON iff stored === true; absent/false = OFF, Deoleo default).
 * The registration number + (Others) name live in `KycDocument.metadata` on the registration document row
 * (`{ govRegistrationNumber?, govRegistrationName? }`); a GST Certificate row carries no metadata — its number is
 * `ChannelPartner.gstNumber`.
 */

export const GOV_REGISTRATION_FEATURE = 'kycGovRegistrationDoc';

export type GovRegistrationDocType =
  | 'GST_CERTIFICATE'
  | 'GOVREG_FSSAI_LICENSE'
  | 'GOVREG_TRADE_LICENSE'
  | 'GOVREG_SHOP_ESTABLISHMENT'
  | 'GOVREG_UDYAM_CERTIFICATE'
  | 'GOVREG_OTHER';

/** Dropdown order (GST first = default). */
export const GOV_REG_DOC_TYPES: readonly GovRegistrationDocType[] = [
  'GST_CERTIFICATE',
  'GOVREG_FSSAI_LICENSE',
  'GOVREG_TRADE_LICENSE',
  'GOVREG_SHOP_ESTABLISHMENT',
  'GOVREG_UDYAM_CERTIFICATE',
  'GOVREG_OTHER',
] as const;

/** The five non-GST registration types (every `GOVREG_*`). */
export const GOV_REG_NON_GST_TYPES: readonly GovRegistrationDocType[] = GOV_REG_DOC_TYPES.filter(
  (t) => t !== 'GST_CERTIFICATE',
);

/** Types whose registration number is compulsory (STANDARD variant). Others: number optional; GST: the GSTIN. */
export const GOV_REG_NUMBER_REQUIRED: ReadonlySet<GovRegistrationDocType> = new Set<GovRegistrationDocType>([
  'GOVREG_FSSAI_LICENSE',
  'GOVREG_UDYAM_CERTIFICATE',
  'GOVREG_TRADE_LICENSE',
  'GOVREG_SHOP_ESTABLISHMENT',
]);

export const GOV_REG_LABELS: Record<GovRegistrationDocType, string> = {
  GST_CERTIFICATE: 'GST Certificate',
  GOVREG_FSSAI_LICENSE: 'FSSAI License',
  GOVREG_TRADE_LICENSE: 'Trade License',
  GOVREG_SHOP_ESTABLISHMENT: 'Shop & Establishment',
  GOVREG_UDYAM_CERTIFICATE: 'Udyam Certificate',
  GOVREG_OTHER: 'Others',
};

export const GOV_REG_HEADING = 'Government Registration Document';

export const GOV_REG_EXPORT_HEADERS = {
  doc: 'Government Registration Document',
  type: 'Government Registration Document Type',
  number: 'Registration No.',
} as const;

/** Flag-ON labels for the two KYC review fields (keys/values unchanged). */
export const GOV_REG_FIELD_LABELS = {
  GST_DOCUMENT: 'Government Registration Document',
  PAN_CHECK: 'PAN Check',
} as const;

export const GOV_REG_META_NUMBER = 'govRegistrationNumber';
export const GOV_REG_META_NAME = 'govRegistrationName';

export const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const FSSAI_REGEX = /^\d{14}$/;
export const UDYAM_REGEX = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/;

/** Free-text registration number length (Trade / Shop & Est / Others). */
export const GOV_REG_FREE_TEXT_MAX = 50;
/** Others document-name length (after trim). */
export const GOV_REG_NAME_MIN = 2;
export const GOV_REG_NAME_MAX = 80;

/** ON iff `features.kycGovRegistrationDoc === true` (absent / false / non-boolean / no blob → OFF). */
export function isGovRegistrationEnabled(features: unknown): boolean {
  if (!features || typeof features !== 'object' || Array.isArray(features)) return false;
  return (features as Record<string, unknown>)[GOV_REGISTRATION_FEATURE] === true;
}

export function isGovRegType(t: unknown): t is GovRegistrationDocType {
  return typeof t === 'string' && (GOV_REG_DOC_TYPES as readonly string[]).includes(t);
}

export function isNonGstGovRegType(t: unknown): boolean {
  return typeof t === 'string' && (GOV_REG_NON_GST_TYPES as readonly string[]).includes(t);
}

/** trim, collapse inner whitespace, upper-case; '' → null. */
export function normalizeGovRegNumber(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().replace(/\s+/g, ' ').toUpperCase();
  return v ? v : null;
}

/**
 * The registration-number error (§5.2 wording) or null. `number` is already normalized (normalizeGovRegNumber).
 * `required` = the caller's rule (STANDARD: GOV_REG_NUMBER_REQUIRED.has(type); SO variant / Others: false) — a
 * provided number is always format-checked. GST_CERTIFICATE → null (the GSTIN has its own existing checks).
 */
export function govRegNumberError(
  type: GovRegistrationDocType,
  number: string | null,
  required: boolean,
): string | null {
  if (type === 'GST_CERTIFICATE') return null;
  const blank = number == null || number === '';
  if (blank) {
    if (!required) return null;
  }
  switch (type) {
    case 'GOVREG_FSSAI_LICENSE':
      return !blank && FSSAI_REGEX.test(number as string) ? null : 'FSSAI License number must be exactly 14 digits.';
    case 'GOVREG_UDYAM_CERTIFICATE':
      return !blank && UDYAM_REGEX.test(number as string) ? null : 'Udyam number must look like UDYAM-XX-00-0000000.';
    case 'GOVREG_OTHER':
      // Optional for Others (§5.2 rule 5) — the caller passes required=false; a provided number is 1–50.
      if (blank) return `Registration No. is required (up to ${GOV_REG_FREE_TEXT_MAX} characters).`;
      return (number as string).length <= GOV_REG_FREE_TEXT_MAX
        ? null
        : `Registration No. can be up to ${GOV_REG_FREE_TEXT_MAX} characters.`;
    case 'GOVREG_TRADE_LICENSE':
    case 'GOVREG_SHOP_ESTABLISHMENT':
      return !blank && (number as string).length <= GOV_REG_FREE_TEXT_MAX
        ? null
        : `${GOV_REG_LABELS[type]} number is required (up to ${GOV_REG_FREE_TEXT_MAX} characters).`;
    default:
      return null;
  }
}

/** Others document-name error: 2–80 characters after trim. `required` false → blank OK, a provided name still checked. */
export function govRegNameError(name: string | null, required: boolean): string | null {
  const v = typeof name === 'string' ? name.trim() : '';
  if (!v) return required ? 'Document name is required (2–80 characters).' : null;
  return v.length < GOV_REG_NAME_MIN || v.length > GOV_REG_NAME_MAX
    ? 'Document name is required (2–80 characters).'
    : null;
}

/** "Others — <name>" for GOVREG_OTHER with a name, else GOV_REG_LABELS[type]. */
export function govRegDisplayLabel(type: GovRegistrationDocType, name?: string | null): string {
  const n = typeof name === 'string' ? name.trim() : '';
  if (type === 'GOVREG_OTHER' && n) return `${GOV_REG_LABELS.GOVREG_OTHER} — ${n}`;
  return GOV_REG_LABELS[type];
}

/** Mask exactly like KycService.maskPartnerSensitiveFields: '****' + last 4 (≤4 chars → '****'); null/'' unchanged. */
export function maskGovRegNumber(v: string | null): string | null {
  if (typeof v !== 'string' || v.length === 0) return v;
  return v.length <= 4 ? '****' : `****${v.slice(-4)}`;
}

export interface GovRegistrationSummary {
  /** null = legacy (no registration doc + no GSTIN). */
  type: GovRegistrationDocType | null;
  /** govRegDisplayLabel(type, name); null when type is null. */
  label: string | null;
  /** GST → effective GSTIN; else the metadata number (the caller masks per reader). */
  number: string | null;
  /** GOVREG_OTHER only. */
  name: string | null;
  /** type === 'GST_CERTIFICATE' (legacy with a GSTIN → GST). */
  isGst: boolean;
  /** GST cert carried from the group at create. */
  inherited: boolean;
  invoiceGstinSource: 'OWN' | 'GROUP' | 'NONE';
}

function metaString(metadata: unknown, key: string): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const v = (metadata as Record<string, unknown>)[key];
  return typeof v === 'string' && v.trim() ? v : null;
}

function timeOf(d: Date | string | undefined): number {
  if (d == null) return Number.NEGATIVE_INFINITY;
  const t = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/**
 * The submission's registration summary. Newest doc whose type ∈ GOV_REG_DOC_TYPES (by createdAt; on a tie / no
 * dates, the LAST in input order) decides the type; none + a GSTIN → GST (number = GSTIN); none + no GSTIN → type
 * null (legacy). GST → number = `gstNumber` (blank → null). Non-GST → number/name from metadata (name only for Others).
 */
export function govRegistrationFromDocs(
  docs: { documentType: string; metadata?: unknown; createdAt?: Date | string }[],
  gstNumber: string | null,
  opts?: { inherited?: boolean; invoiceGstinSource?: 'OWN' | 'GROUP' | 'NONE' },
): GovRegistrationSummary {
  const gstin = typeof gstNumber === 'string' && gstNumber.trim() ? gstNumber.trim() : null;
  let newest: { documentType: GovRegistrationDocType; metadata?: unknown; t: number } | null = null;
  for (const d of docs ?? []) {
    if (!isGovRegType(d.documentType)) continue;
    const t = timeOf(d.createdAt);
    if (!newest || t >= newest.t) newest = { documentType: d.documentType, metadata: d.metadata, t };
  }
  const type: GovRegistrationDocType | null = newest ? newest.documentType : gstin ? 'GST_CERTIFICATE' : null;
  const isGst = type === 'GST_CERTIFICATE';
  const name = type === 'GOVREG_OTHER' ? metaString(newest?.metadata, GOV_REG_META_NAME) : null;
  const number = type == null ? null : isGst ? gstin : metaString(newest?.metadata, GOV_REG_META_NUMBER);
  return {
    type,
    label: type ? govRegDisplayLabel(type, name) : null,
    number,
    name: name ? name.trim() : null,
    isGst,
    inherited: opts?.inherited === true,
    invoiceGstinSource: opts?.invoiceGstinSource ?? (isGst && gstin ? 'OWN' : 'NONE'),
  };
}
