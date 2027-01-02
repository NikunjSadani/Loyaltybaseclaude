/**
 * asm-declaration.ts — pure (no Prisma, no I/O) wording + rules of the Bajaj Sub-D "DECLARATION BY AREA SALES MANAGER
 * (ASM)" signed at the approver step that hands a Sub-D KYC to Gifsy (owner-approved 2027-01-02; contract:
 * platform/docs/plans/SUBSTOCKIST-KYC.md §5). The SINGLE source of the document: the API renders it (GET
 * approver-declaration), hashes its plain text, stores the snapshot and builds the PDF from it; the frontend only draws
 * the segments it receives (filled values flagged `v` → highlighted), so screen, hash and PDF can never drift.
 *
 * Gate: a submission filed under the SUBSTOCKIST outlet-type policy on the Bajaj tenant (the wording is addressed to
 * BCCL). Every other tenant / policy never reaches this module.
 */
import { createHash } from 'crypto';
import { isBajajTenant } from '../common/hierarchy-labels';
import { isSubstockistPolicy } from './substockist-kyc.helper';

/** A run of declaration text; `v` = a filled-in value (highlighted green/bold on screen and bold green in the PDF). */
export type DeclSeg = { t: string; v?: boolean };

export const ASM_DECL_TITLE = 'DECLARATION BY AREA SALES MANAGER (ASM)';
export const ASM_DECL_SUBTITLE = '(Confirmation of Genuineness of Sub-D and KYC)';
export const ASM_DECL_ADDRESSEE = [
  'To,',
  'Bajaj Consumer Care Limited (BCCL)',
  '1231, Solitaire Corporate Park,',
  '151, M. Vasanji Marg, Opp. Apple Heritage,',
  'Chakala, Andheri East, Mumbai- 400 093',
] as const;
/** The title printed under the signature for a real ASM (any other live approver prints their own level name). */
export const ASM_DESIGNATION = 'Area Sales Manager';
/** PDF file name of the stored document. */
export const ASM_DECL_FILE_NAME = 'asm-declaration.pdf';

/** Does this submission need the declaration at its final manager step? (Bajaj + SUBSTOCKIST policy only.) */
export function asmDeclarationApplies(clientId: string | null | undefined, kycPolicy: string | null | undefined): boolean {
  return isBajajTenant(clientId) && isSubstockistPolicy(kycPolicy);
}

/** The approver's printed designation: 'Area Sales Manager' for an ASM, else their real hierarchy level name. */
export function approverDesignationFor(levelCode: string | null | undefined, levelName: string | null | undefined): string {
  if ((levelCode ?? '').trim().toUpperCase() === 'ASM') return ASM_DESIGNATION;
  return (levelName ?? '').trim() || (levelCode ?? '').trim();
}

/** IST DD-MM-YYYY. */
export function ddmmyyyyIst(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60 * 1000);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${ist.getUTCFullYear()}`;
}

/** IST DD-MM-YYYY HH:mm (audit lines only — never inside the declaration text). */
export function ddmmyyyyHhmmIst(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mi = String(ist.getUTCMinutes()).padStart(2, '0');
  return `${ddmmyyyyIst(d)} ${hh}:${mi}`;
}

/** Every value a blank of the document is filled from (strings already trimmed; '' = missing). */
export interface AsmDeclarationFields {
  outletName: string;
  /** Sub-D DMS Code = Outlet.outletCode (owner 2027-01-02). */
  outletCode: string;
  distributorName: string;
  distributorCode: string;
  /** KYC-captured address: line1, line2, city, state, pincode (staged re-KYC values first). */
  outletAddress: string;
  approverName: string;
  approverDesignation: string;
  /** "HQ." = the approver's SalesUser.employeeCode (owner 2027-01-02). */
  approverEmployeeCode: string;
  /** KYC submittedAt, IST DD-MM-YYYY. */
  kycDate: string;
  submitterName: string;
  submitterDesignation: string;
  /** The approval (= market-visit) date, IST DD-MM-YYYY. */
  approvalDate: string;
  /** The approver's current city by GPS, or what they typed when GPS is unavailable. */
  place: string;
}

/** The blanks that must be filled, with a plain label and who can fix a missing one (no silent pass-through). */
export const ASM_DECL_REQUIRED: ReadonlyArray<{ key: keyof AsmDeclarationFields; label: string; fixBy: string }> = [
  { key: 'outletName', label: 'Sub-D outlet name', fixBy: 'Gifsy or your client admin (Outlet Master upload)' },
  { key: 'outletCode', label: 'Sub-D DMS code (outlet code)', fixBy: 'Gifsy or your client admin (Outlet Master upload)' },
  { key: 'distributorName', label: 'Distributor name', fixBy: 'Gifsy or your client admin (Outlet Master upload)' },
  { key: 'distributorCode', label: 'Distributor code', fixBy: 'Gifsy or your client admin (Outlet Master upload)' },
  {
    key: 'outletAddress',
    label: 'Sub-D address (street, city, state and pincode)',
    // A field-flagged re-KYC pins the stored address (applyReKycTextLock), so a rejection alone can't change it.
    fixBy: 'the rep — reject this KYC with a note so the address is captured again, or ask Gifsy to flag the address for re-KYC',
  },
  { key: 'approverName', label: 'Your name', fixBy: 'your client admin (Employee Hierarchy)' },
  { key: 'approverDesignation', label: 'Your designation (hierarchy level)', fixBy: 'your client admin (Employee Hierarchy)' },
  { key: 'approverEmployeeCode', label: 'Your employee code (HQ)', fixBy: 'your client admin (Employee Hierarchy)' },
  { key: 'kycDate', label: 'KYC date', fixBy: 'Gifsy support' },
  { key: 'submitterName', label: 'Name of the rep who did the KYC', fixBy: 'your client admin (Employee Hierarchy)' },
  {
    key: 'submitterDesignation',
    label: 'Designation of the rep who did the KYC',
    fixBy: 'your client admin (Employee Hierarchy)',
  },
];

export interface MissingDeclField {
  field: keyof AsmDeclarationFields;
  label: string;
  fixBy: string;
}

/** The required blanks that are empty (place is handled by the caller: GPS city, else a required typed value). */
export function asmDeclarationMissing(f: AsmDeclarationFields): MissingDeclField[] {
  return ASM_DECL_REQUIRED.filter((r) => !String(f[r.key] ?? '').trim()).map((r) => ({
    field: r.key,
    label: r.label,
    fixBy: r.fixBy,
  }));
}

/** One sentence for a 400 that names every missing field and who can fix it. */
export function asmDeclarationMissingMessage(missing: MissingDeclField[]): string {
  return (
    'The ASM declaration cannot be signed yet — missing: ' +
    missing.map((m) => `${m.label} (fix: ${m.fixBy})`).join('; ') +
    '.'
  );
}

/**
 * A blank's value as printed: zero-width / BOM characters removed, line breaks, tabs and repeated whitespace collapsed
 * to one space, trimmed — so e.g. a wrapped Excel cell (outlet master) never blocks signing as "unprintable".
 */
export function cleanDeclValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '').replace(/\s+/g, ' ').trim();
}

// ── Printability (the PDF font is the standard Helvetica = WinAnsi) ─────────────────────────────────────────────
// No bundled font here shapes Indic scripts correctly (pdf-lib does no complex-script shaping), so a value the PDF
// cannot print exactly is REFUSED at signing, naming the field — the signed PDF never shows "?" for a real value.
const WINANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
/** True when every character is printable in WinAnsi (Helvetica). */
export function isWinAnsiPrintable(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WINANSI_EXTRA.has(ch)) continue;
    return false;
  }
  return true;
}

/** Fields whose value has a character the PDF cannot print (same labels / fixers as the missing list). */
export function asmDeclarationUnprintable(f: AsmDeclarationFields): MissingDeclField[] {
  const rows: Array<{ key: keyof AsmDeclarationFields; label: string; fixBy: string }> = [
    ...ASM_DECL_REQUIRED,
    { key: 'place', label: 'Place', fixBy: 'you — type the place in English letters' },
  ];
  return rows
    .filter((r) => !isWinAnsiPrintable(String(f[r.key] ?? '')))
    .map((r) => ({ field: r.key, label: r.label, fixBy: r.fixBy }));
}

/** One sentence for a 400 naming every field the PDF cannot print. */
export function asmDeclarationUnprintableMessage(bad: MissingDeclField[]): string {
  return (
    'The ASM declaration cannot be signed yet — these details contain characters the PDF cannot print (use English ' +
    'letters): ' +
    bad.map((m) => `${m.label} (fix: ${m.fixBy})`).join('; ') +
    '.'
  );
}

/** The KYC-captured address as one line (blank parts dropped); '' when street, city, state or pincode is missing. */
export function composeDeclAddress(p: {
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
}): string {
  const t = cleanDeclValue;
  const line1 = t(p.addressLine1);
  const city = t(p.city);
  const state = t(p.state);
  const pin = t(p.pincode);
  if (!line1 || !city || !state || !pin) return '';
  return [line1, t(p.addressLine2), city, state, pin].filter((x) => x !== '').join(', ');
}

export interface AsmDeclarationDocument {
  title: string;
  subtitle: string;
  addressee: string[];
  subject: DeclSeg[];
  intro: DeclSeg[];
  /** Points 1–5, in order. */
  points: DeclSeg[][];
  approvedBy: { designation: string; name: string; date: string; place: string };
}

/** A blank that could not be filled prints as a visible line (signing is refused while any is missing). */
export const DECL_BLANK = '__________';
const v = (t: string): DeclSeg => ({ t: t.trim() ? t : DECL_BLANK, v: true });
const s = (t: string): DeclSeg => ({ t });

/** The owner's exact wording (2027-01-02) with every blank filled from `f`. */
export function buildAsmDeclarationDocument(f: AsmDeclarationFields): AsmDeclarationDocument {
  return {
    title: ASM_DECL_TITLE,
    subtitle: ASM_DECL_SUBTITLE,
    addressee: [...ASM_DECL_ADDRESSEE],
    subject: [
      s('Subject: Confirmation of Genuineness and KYC of Sub-D M/s '),
      v(f.outletName),
      s(' (Sub-D DMS Code '),
      v(f.outletCode),
      s(')'),
    ],
    intro: [
      s('I, '),
      v(f.approverName),
      s(', '),
      v(f.approverDesignation),
      s(', Bajaj Consumer Care Limited HQ. '),
      v(f.approverEmployeeCode),
      s('), hereby declare and certify that:'),
    ],
    points: [
      [
        s('I have reviewed the KYC carried out on '),
        v(f.kycDate),
        s(' by Mr./Ms. '),
        v(f.submitterName),
        s(', '),
        v(f.submitterDesignation),
        s(', in respect of the Sub-D M/s '),
        v(f.outletName),
        s(' bearing Sub-D DMS Code '),
        v(f.outletCode),
        s(', serviced by the Distributor M/s '),
        v(f.distributorName),
        s(' bearing Distributor Code '),
        v(f.distributorCode),
        s('. Address of the Sub-D is '),
        v(f.outletAddress),
        s('.'),
      ],
      [
        s('I have confirmed through DMS records/ market visit on '),
        v(f.approvalDate),
        s(
          ' that the above Sub-D is a genuine and active business operating from its stated premises, is not fictitious or a dummy entity, and is serviced by the said Distributor in my area.',
        ),
      ],
      [
        s(
          'The registered owner/ proprietor/ partner of the Sub-D has consented to the KYC process, and the following documents of the Sub-D have been collected and uploaded by the ISR/ Sales Officer: (i) photograph of the store board; (ii) photograph of the owner/ proprietor/ partner; (iii) PAN card; (iv) location of the Sub-D (geo-tagged); and (v) GST registration certificate (optional, where available). These documents, together with the bank account details submitted, are in order to the best of my knowledge and belief.',
        ),
      ],
      [s('Based on the above, I confirm that the above Sub-D is genuine and not fictitious, and I approve its KYC.')],
      [s('This declaration may be treated as proof of evidence for all future purposes and audit-related queries.')],
    ],
    approvedBy: { designation: f.approverDesignation, name: f.approverName, date: f.approvalDate, place: f.place },
  };
}

const join = (segs: DeclSeg[]) => segs.map((x) => x.t).join('');

/** The canonical plain text (what is hashed + stored): every line of the document, the drawn signature excepted. */
export function asmDeclarationPlainText(doc: AsmDeclarationDocument): string {
  return [
    doc.title,
    doc.subtitle,
    '',
    ...doc.addressee,
    '',
    join(doc.subject),
    '',
    join(doc.intro),
    ...doc.points.map((p, i) => `${i + 1}. ${join(p)}`),
    '',
    'Approved by:',
    `(${doc.approvedBy.designation})`,
    `Name: ${doc.approvedBy.name}`,
    'Signature: [drawn signature]',
    `Date: ${doc.approvedBy.date}`,
    `Place: ${doc.approvedBy.place}`,
  ].join('\n');
}

/** SHA-256 hex of the exact text (the fingerprint stored with the snapshot and printed on the PDF). */
export const asmDeclarationHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** A typed Place: trimmed, inner whitespace collapsed, 2–80 characters; null when unusable. */
export function normalizeTypedPlace(raw: unknown): string | null {
  const p = cleanDeclValue(raw);
  return p.length >= 2 && p.length <= 80 ? p : null;
}

/** Last-4 masked phone for display (`******3210`). */
export const maskPhone = (p: string | null | undefined): string | null => {
  const d = String(p ?? '').replace(/\D/g, '');
  return d.length >= 4 ? `******${d.slice(-4)}` : null;
};
