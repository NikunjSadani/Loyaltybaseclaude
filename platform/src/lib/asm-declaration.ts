/* ─── Bajaj Sub-D ASM declaration — client types + parsers ─────────────────────────
   The SERVER renders the document (api/src/kyc/asm-declaration.ts — the single source of the wording), hashes it
   and builds the signed PDF. The frontend only draws the segments it receives (filled values flagged `v` →
   highlighted like the SO Declaration) and sends back what it showed. Contract: platform/docs/plans/SUBSTOCKIST-KYC.md §5.
─────────────────────────────────────────────────────────────────────────────── */

/** A run of declaration text; `v` marks a filled-in value (highlighted). */
export type DeclSeg = { t: string; v?: boolean };

export interface AsmDeclarationDocument {
  title: string;
  subtitle: string;
  addressee: string[];
  subject: DeclSeg[];
  intro: DeclSeg[];
  points: DeclSeg[][];
  approvedBy: { designation: string; name: string; date: string; place: string };
}

export interface MissingDeclField {
  field: string;
  label: string;
  fixBy: string;
}

/** POST /v1/kyc/:id/approver-declaration (a read; body { lat?, lng?, place? }) (§5.2). */
export interface ApproverDeclarationResponse {
  kycPolicy: string;
  requiredAtThisStep: boolean;
  ready?: boolean;
  missing?: MissingDeclField[];
  missingMessage?: string | null;
  /** Fields with characters the PDF cannot print — signing is refused until they are fixed. */
  unprintable?: MissingDeclField[];
  unprintableMessage?: string | null;
  placeRequired?: boolean;
  placeSource?: 'GPS' | 'TYPED' | null;
  gpsCityNotFound?: boolean;
  /** The city the GPS fix resolved to (null = none). */
  gpsCity?: string | null;
  document?: AsmDeclarationDocument;
  text?: string;
  textHash?: string;
  approver?: {
    name?: string | null;
    designation?: string | null;
    employeeCode?: string | null;
    phoneMasked?: string | null;
    hasPhone?: boolean;
  };
}

/** The detail-view `approverDeclaration` block (§5.7) — present only on a Bajaj Sub-D KYC. */
export interface ApproverDeclarationRecordView {
  required: boolean;
  signed: boolean;
  requiredAtThisStep: boolean;
  passedWithoutDeclaration: boolean;
  signedAt: string | null;
  approverName: string | null;
  approverDesignation: string | null;
  approverEmployeeCode: string | null;
  place: string | null;
  placeSource: 'GPS' | 'TYPED' | null;
  /** A GPS fix was taken — with a TYPED place it means no city was found from the fix. */
  placeGpsFix: boolean;
  /** The city the GPS fix suggested (set when a typed place corrected it). */
  placeGpsCity: string | null;
  otpVerifiedAt: string | null;
  textHash: string | null;
  document: AsmDeclarationDocument | null;
  pdfDocumentId: string | null;
}

const str = (x: unknown): string | null => (typeof x === 'string' && x.trim() ? x : null);

function isSegs(x: unknown): x is DeclSeg[] {
  return Array.isArray(x) && x.every((s) => !!s && typeof s === 'object' && typeof (s as DeclSeg).t === 'string');
}

/** A well-formed server document, else null (a malformed one is never drawn half-way). */
export function parseDeclarationDocument(x: unknown): AsmDeclarationDocument | null {
  if (!x || typeof x !== 'object') return null;
  const d = x as Record<string, unknown>;
  const ab = d.approvedBy as Record<string, unknown> | undefined;
  if (
    typeof d.title !== 'string' ||
    typeof d.subtitle !== 'string' ||
    !Array.isArray(d.addressee) ||
    !isSegs(d.subject) ||
    !isSegs(d.intro) ||
    !Array.isArray(d.points) ||
    !d.points.every(isSegs) ||
    !ab ||
    typeof ab !== 'object'
  ) {
    return null;
  }
  return {
    title: d.title,
    subtitle: d.subtitle,
    addressee: d.addressee.map(String),
    subject: d.subject,
    intro: d.intro,
    points: d.points as DeclSeg[][],
    approvedBy: {
      designation: String(ab.designation ?? ''),
      name: String(ab.name ?? ''),
      date: String(ab.date ?? ''),
      place: String(ab.place ?? ''),
    },
  };
}

/** The detail block, or null when absent (every non-Sub-D KYC). */
export function parseApproverDeclarationRecord(v: unknown): ApproverDeclarationRecordView | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return {
    required: o.required === true,
    signed: o.signed === true,
    requiredAtThisStep: o.requiredAtThisStep === true,
    passedWithoutDeclaration: o.passedWithoutDeclaration === true,
    signedAt: str(o.signedAt),
    approverName: str(o.approverName),
    approverDesignation: str(o.approverDesignation),
    approverEmployeeCode: str(o.approverEmployeeCode),
    place: str(o.place),
    placeSource: o.placeSource === 'GPS' || o.placeSource === 'TYPED' ? o.placeSource : null,
    placeGpsFix: o.placeGpsFix === true,
    placeGpsCity: str(o.placeGpsCity),
    otpVerifiedAt: str(o.otpVerifiedAt),
    textHash: str(o.textHash),
    document: parseDeclarationDocument(o.document),
    pdfDocumentId: str(o.pdfDocumentId),
  };
}

/**
 * The signed PDF's view URL: the document whose id is the snapshot's `pdfDocumentId` — never "the first
 * ASM_DECLARATION" (a KYC could hold more than one). Null when there is no signed snapshot or no such document.
 */
export function asmDeclarationPdfUrlOf(documents: unknown, approverDeclaration: unknown): string | null {
  const pdfId =
    approverDeclaration && typeof approverDeclaration === 'object'
      ? (approverDeclaration as { pdfDocumentId?: unknown }).pdfDocumentId
      : null;
  if (typeof pdfId !== 'string' || !pdfId || !Array.isArray(documents)) return null;
  const d = (documents as Array<{ id?: string; documentType?: string; viewUrl?: string | null }>).find(
    (x) => x?.id === pdfId && x?.documentType === 'ASM_DECLARATION',
  );
  return d?.viewUrl ?? null;
}

/** "******3210" → "••••3210" (display only). */
export function displayMaskedPhone(masked: string | null | undefined): string | null {
  const d = String(masked ?? '').replace(/\D/g, '');
  return d.length >= 4 ? `••••${d.slice(-4)}` : null;
}

/** A usable link for the PDF: an http(s) signed URL, a same-origin path, or an inline data: PDF — never a placeholder. */
export function usablePdfUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  return /^https?:\/\//i.test(u) || /^\/(?!\/)/.test(u) || /^data:application\/pdf/i.test(u) ? u : null;
}
