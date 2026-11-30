/**
 * Scratch cards — outlet-list upload classification (PURE; WP-W2, design §5.1 "outlets/upload").
 *
 * Every parsed row becomes exactly one of:
 *   NEW        — not yet in this campaign's list → created inList=true (D6/D7: name locked when given).
 *   UPDATE     — in the list (or created on the spot by a rep) and the file changes something.
 *   UNCHANGED  — in the list and nothing to change (blank cells KEEP current values — never clear them).
 *   CONFLICT   — not applied, with the reason (owner rule: never silently):
 *                · the outlet is already redeemed with a bound mobile ≠ the file's list mobile (design §5.1, M4);
 *                · the file's list mobile is already bound to ANOTHER outlet of the campaign (that outlet's OTP
 *                  could never be sent — M4 + the one-mobile-one-outlet binding of D4).
 * Plus per-row `warnings` (applied, but shown): a list mobile shared with another outlet; an ambiguous KYC match.
 * Redeemed outlets: boundMobile / upiId / clubId are never written by an upload and are reported in `kept`.
 */
import type { ScratchOutletNameSource } from '@prisma/client';
import { maskMobile, type ParsedScratchOutletRow } from './scratch-outlets.parse';

export interface ExistingScratchOutlet {
  id: string;
  outletCode: string;
  outletCodeKey: string;
  name: string | null;
  nameSource: ScratchOutletNameSource;
  inList: boolean;
  uploadMobile: string | null;
  uploadZone: string | null;
  uploadExtra: unknown;
  matchedOutletId: string | null;
  matchedPartnerId: string | null;
  boundMobile: string | null;
  upiId: string | null;
  clubId: string | null;
}

/** A portal (KYC) Outlet of the SAME tenant whose code matches ignoring case. */
export interface PortalOutletMatch {
  id: string;
  outletCode: string;
  partnerId: string | null;
}

export type ScratchOutletRowKind = 'NEW' | 'UPDATE' | 'UNCHANGED' | 'CONFLICT';

export interface ScratchOutletWriteData {
  name?: string | null;
  nameSource?: ScratchOutletNameSource;
  inList?: boolean;
  uploadMobile?: string | null;
  uploadZone?: string | null;
  uploadExtra?: Record<string, string> | null;
  matchedOutletId?: string | null;
  matchedPartnerId?: string | null;
}

export interface ClassifiedScratchOutletRow {
  rowNumber: number;
  outletCode: string;
  outletCodeKey: string;
  kind: ScratchOutletRowKind;
  existingId: string | null;
  /** UPDATE: what changes, in plain words. */
  changes: string[];
  /** Redeemed outlet: what the upload leaves alone. */
  kept: string[];
  warnings: string[];
  /** CONFLICT: why it is not applied. */
  reasons: string[];
  kycLink: { outletId: string; partnerId: string | null; portalOutletCode: string } | null;
  /** NEW: every column; UPDATE: only the changed ones. */
  data: ScratchOutletWriteData;
  /** Optimistic guard for the confirm write: the boundMobile this classification saw. */
  expectBoundMobile: string | null;
  /** For the preview table. */
  name: string | null;
  mobileMasked: string | null;
  zone: string | null;
}

export interface ClassifiedScratchOutletUpload {
  newRows: ClassifiedScratchOutletRow[];
  updateRows: ClassifiedScratchOutletRow[];
  unchangedRows: ClassifiedScratchOutletRow[];
  conflictRows: ClassifiedScratchOutletRow[];
}

export interface ClassifyInput {
  rows: ParsedScratchOutletRow[];
  /** Outlets of THIS campaign keyed by outletCodeKey (only the file's keys are needed). */
  existingByKey: Map<string, ExistingScratchOutlet>;
  /** Portal outlets of THIS tenant keyed by upper(code). */
  portalByKey: Map<string, PortalOutletMatch[]>;
  /** Outlets of THIS campaign whose uploadMobile or boundMobile is one of the file's mobiles. */
  mobileHolders: ExistingScratchOutlet[];
}

const stableJson = (v: unknown): string => {
  if (v == null) return 'null';
  if (typeof v !== 'object' || Array.isArray(v)) return JSON.stringify(v);
  const o = v as Record<string, unknown>;
  return JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
};

export function classifyScratchOutletRows(input: ClassifyInput): ClassifiedScratchOutletUpload {
  const { rows, existingByKey, portalByKey, mobileHolders } = input;

  // Effective list mobile per outlet after this upload: DB value, overridden by the file's non-blank mobile.
  const effective = new Map<string, { code: string; mobile: string }>();
  for (const h of mobileHolders) if (h.uploadMobile) effective.set(h.outletCodeKey, { code: h.outletCode, mobile: h.uploadMobile });
  for (const r of rows) {
    if (r.mobile) effective.set(r.outletCodeKey, { code: r.outletCode, mobile: r.mobile });
    else if (!effective.has(r.outletCodeKey)) {
      const ex = existingByKey.get(r.outletCodeKey);
      if (ex?.uploadMobile) effective.set(r.outletCodeKey, { code: ex.outletCode, mobile: ex.uploadMobile });
    }
  }
  const listCodesByMobile = new Map<string, Array<{ key: string; code: string }>>();
  for (const [key, v] of effective) listCodesByMobile.set(v.mobile, [...(listCodesByMobile.get(v.mobile) ?? []), { key, code: v.code }]);
  const boundOwner = new Map<string, { key: string; code: string }>();
  for (const h of mobileHolders) if (h.boundMobile) boundOwner.set(h.boundMobile, { key: h.outletCodeKey, code: h.outletCode });

  const out: ClassifiedScratchOutletUpload = { newRows: [], updateRows: [], unchangedRows: [], conflictRows: [] };

  for (const r of rows) {
    const ex = existingByKey.get(r.outletCodeKey) ?? null;
    const warnings: string[] = [];
    const reasons: string[] = [];
    const kept: string[] = [];

    // KYC auto-link (case-insensitive code, same tenant). Ambiguous ⇒ not linked, loud.
    const portal = portalByKey.get(r.outletCodeKey) ?? [];
    let kycLink: ClassifiedScratchOutletRow['kycLink'] = null;
    if (portal.length === 1) kycLink = { outletId: portal[0].id, partnerId: portal[0].partnerId, portalOutletCode: portal[0].outletCode };
    else if (portal.length > 1) {
      warnings.push(
        `Matches ${portal.length} portal outlets that differ only in upper / lower case (${portal.map((p) => p.outletCode).join(', ')}) — not linked to a KYC outlet. Fix the portal outlet codes first.`,
      );
    }

    // M4 / D4 conflicts on the list mobile.
    if (r.mobile) {
      if (ex?.boundMobile && ex.boundMobile !== r.mobile) {
        reasons.push(
          `This outlet is already redeemed with mobile ${maskMobile(ex.boundMobile)}; the file's mobile ${maskMobile(r.mobile)} would block its next OTP. Not applied — correct the file or leave the mobile blank.`,
        );
      }
      const owner = boundOwner.get(r.mobile);
      if (owner && owner.key !== r.outletCodeKey) {
        reasons.push(
          `Mobile ${maskMobile(r.mobile)} is already bound to outlet ${owner.code} in this campaign (one mobile redeems for one outlet), so this outlet's OTP could never be sent. Not applied.`,
        );
      }
      const sharing = (listCodesByMobile.get(r.mobile) ?? []).filter((x) => x.key !== r.outletCodeKey);
      if (sharing.length && !reasons.length) {
        warnings.push(
          `Mobile ${maskMobile(r.mobile)} is also the list mobile of outlet ${sharing.map((s) => s.code).join(', ')} — a mobile can redeem for only one outlet per campaign, so only the first of them to redeem will get cards.`,
        );
      }
    }

    if (ex && (ex.boundMobile || ex.upiId || ex.clubId)) {
      const parts = [ex.boundMobile ? `bound mobile ${maskMobile(ex.boundMobile)}` : null, ex.upiId ? 'UPI ID' : null, ex.clubId ? 'club' : null].filter(Boolean);
      kept.push(`Already redeemed — its ${parts.join(', ')} ${parts.length > 1 ? 'are' : 'is'} kept (an upload never changes them).`);
    }

    const base = {
      rowNumber: r.rowNumber,
      outletCode: r.outletCode,
      outletCodeKey: r.outletCodeKey,
      existingId: ex?.id ?? null,
      kept,
      warnings,
      reasons,
      kycLink,
      expectBoundMobile: ex?.boundMobile ?? null,
      name: r.name ?? ex?.name ?? null,
      mobileMasked: maskMobile(r.mobile ?? ex?.uploadMobile ?? null),
      zone: r.zone ?? ex?.uploadZone ?? null,
    };

    if (reasons.length) {
      out.conflictRows.push({ ...base, kind: 'CONFLICT', changes: [], data: {} });
      continue;
    }

    if (!ex) {
      out.newRows.push({
        ...base,
        kind: 'NEW',
        changes: [],
        data: {
          name: r.name,
          nameSource: r.name ? 'UPLOAD' : 'NONE',
          inList: true,
          uploadMobile: r.mobile,
          uploadZone: r.zone,
          uploadExtra: r.extra,
          matchedOutletId: kycLink?.outletId ?? null,
          matchedPartnerId: kycLink?.partnerId ?? null,
        },
      });
      continue;
    }

    const data: ScratchOutletWriteData = {};
    const changes: string[] = [];
    if (!ex.inList) {
      data.inList = true;
      changes.push('Added to the list (was created on the spot by a rep — "not in list")');
    }
    if (r.name && (r.name !== ex.name || ex.nameSource !== 'UPLOAD')) {
      data.name = r.name;
      data.nameSource = 'UPLOAD';
      changes.push(ex.name && ex.name !== r.name ? `Name "${ex.name}" → "${r.name}" (locked for reps)` : `Name set to "${r.name}" (locked for reps)`);
    }
    if (r.mobile && r.mobile !== ex.uploadMobile) {
      data.uploadMobile = r.mobile;
      changes.push(ex.uploadMobile ? `List mobile ${maskMobile(ex.uploadMobile)} → ${maskMobile(r.mobile)}` : `List mobile set to ${maskMobile(r.mobile)}`);
    }
    if (r.zone && r.zone !== ex.uploadZone) {
      data.uploadZone = r.zone;
      changes.push(ex.uploadZone ? `Zone "${ex.uploadZone}" → "${r.zone}"` : `Zone set to "${r.zone}"`);
    }
    if (r.extra && stableJson(r.extra) !== stableJson(ex.uploadExtra)) {
      data.uploadExtra = r.extra;
      changes.push('Reference columns updated');
    }
    if (kycLink && kycLink.outletId !== ex.matchedOutletId) {
      data.matchedOutletId = kycLink.outletId;
      data.matchedPartnerId = kycLink.partnerId;
      changes.push(`Linked to portal outlet ${kycLink.portalOutletCode}`);
    }
    if (changes.length) out.updateRows.push({ ...base, kind: 'UPDATE', changes, data });
    else out.unchangedRows.push({ ...base, kind: 'UNCHANGED', changes: [], data: {} });
  }
  return out;
}
