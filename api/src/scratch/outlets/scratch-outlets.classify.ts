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
 *   REJECTED   — not applied (owner 2026-11-30 "Outlet upload"): the row's list mobile is shared — with ANY other row
 *                of the file, or with an existing DIFFERENT outlet of the campaign that keeps it after this upload.
 *                EVERY such row is rejected, its reason naming the other row numbers / outlet IDs. "Keeps it": an
 *                outlet not in the file, in the file with a blank mobile, or whose own row is not applied (iterated
 *                to a fixed point, so a chain of moves is judged on what will really be stored). The rare race at
 *                confirm time (a mobile bound to another outlet a moment earlier) is accepted — redemption refuses it.
 * Plus per-row `warnings` (applied, but shown): an ambiguous KYC match.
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

export type ScratchOutletRowKind = 'NEW' | 'UPDATE' | 'UNCHANGED' | 'CONFLICT' | 'REJECTED';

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
  /** CONFLICT / REJECTED: why it is not applied. */
  reasons: string[];
  kycLink: { outletId: string; partnerId: string | null; portalOutletCode: string } | null;
  /** NEW: every column; UPDATE: only the changed ones. */
  data: ScratchOutletWriteData;
  /** Optimistic guard for the confirm write: the boundMobile this classification saw. */
  expectBoundMobile: string | null;
  /** For the preview table. */
  name: string | null;
  mobileMasked: string | null;
  /** The row's mobile in full — staff see outlet mobiles in full (owner 2026-11-30); the preview showed only the masked one. */
  mobile: string | null;
  zone: string | null;
}

export interface ClassifiedScratchOutletUpload {
  newRows: ClassifiedScratchOutletRow[];
  updateRows: ClassifiedScratchOutletRow[];
  unchangedRows: ClassifiedScratchOutletRow[];
  conflictRows: ClassifiedScratchOutletRow[];
  /** Shared list mobile (in the file or with an existing outlet) — not applied. */
  rejectedRows: ClassifiedScratchOutletRow[];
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

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * Shared list mobiles (owner 2026-11-30): reason per row key. In-file sharing is judged on the file alone; sharing with an
 * existing outlet uses the list mobile that outlet will really have after this upload — its stored one when it is not in
 * the file, its row leaves the mobile blank, or its row is not applied (`notApplied` grows to a fixed point).
 */
function sharedMobileReasons(
  rows: ParsedScratchOutletRow[],
  existingByKey: Map<string, ExistingScratchOutlet>,
  mobileHolders: ExistingScratchOutlet[],
  conflictKeys: Set<string>,
  boundOwner: Map<string, { key: string; code: string }>,
): Map<string, string> {
  const fileRowsByMobile = new Map<string, ParsedScratchOutletRow[]>();
  for (const r of rows) if (r.mobile) fileRowsByMobile.set(r.mobile, [...(fileRowsByMobile.get(r.mobile) ?? []), r]);
  const fileRowByKey = new Map(rows.map((r) => [r.outletCodeKey, r]));

  // Stored list mobile of every existing outlet we know of (DB holders of the file's mobiles + the file's own outlets).
  const stored = new Map<string, { code: string; mobile: string }>();
  for (const h of [...mobileHolders, ...existingByKey.values()]) {
    if (h.uploadMobile) stored.set(h.outletCodeKey, { code: h.outletCode, mobile: h.uploadMobile });
  }

  const reasons = new Map<string, string>();
  const notApplied = new Set(conflictKeys);
  for (;;) {
    // The list mobile each existing outlet still has after this upload.
    const keptByMobile = new Map<string, Array<{ key: string; code: string }>>();
    for (const [key, v] of stored) {
      const fr = fileRowByKey.get(key);
      const keeps = !fr || !fr.mobile || notApplied.has(key);
      if (keeps) keptByMobile.set(v.mobile, [...(keptByMobile.get(v.mobile) ?? []), { key, code: v.code }]);
    }
    let grew = false;
    for (const r of rows) {
      if (!r.mobile || reasons.has(r.outletCodeKey)) continue;
      const inFile = (fileRowsByMobile.get(r.mobile) ?? []).filter((x) => x.outletCodeKey !== r.outletCodeKey);
      const bound = boundOwner.get(r.mobile);
      const inCampaign = (keptByMobile.get(r.mobile) ?? []).filter(
        // the outlet itself is not "another" outlet; an outlet the mobile is BOUND to is already a CONFLICT reason
        (x) => x.key !== r.outletCodeKey && !(bound && bound.key === x.key),
      );
      if (!inFile.length && !inCampaign.length) continue;
      const parts: string[] = [];
      if (inFile.length) {
        const rowsLabel = `${plural(inFile.length, 'row', 'rows')} ${inFile.map((x) => x.rowNumber).join(', ')}`;
        const codesLabel = `${plural(inFile.length, 'outlet', 'outlets')} ${inFile.map((x) => x.outletCode).join(', ')}`;
        parts.push(`used on ${rowsLabel} (${codesLabel}) of this file`);
      }
      if (inCampaign.length) {
        parts.push(`already the list mobile of ${plural(inCampaign.length, 'outlet', 'outlets')} ${inCampaign.map((x) => x.code).join(', ')} in this campaign`);
      }
      reasons.set(
        r.outletCodeKey,
        `Mobile ${maskMobile(r.mobile)} is ${parts.join(' and ')} — a list mobile can belong to only one outlet. Not applied — give each outlet its own mobile, or leave the mobile blank.`,
      );
      notApplied.add(r.outletCodeKey);
      grew = true;
    }
    if (!grew) break;
  }
  return reasons;
}

export function classifyScratchOutletRows(input: ClassifyInput): ClassifiedScratchOutletUpload {
  const { rows, existingByKey, portalByKey, mobileHolders } = input;

  const boundOwner = new Map<string, { key: string; code: string }>();
  for (const h of mobileHolders) if (h.boundMobile) boundOwner.set(h.boundMobile, { key: h.outletCodeKey, code: h.outletCode });

  // M4 / D4 conflicts on the list mobile (decided first: a conflicting row keeps its stored list mobile).
  const conflictReasons = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.mobile) continue;
    const ex = existingByKey.get(r.outletCodeKey) ?? null;
    const rs: string[] = [];
    if (ex?.boundMobile && ex.boundMobile !== r.mobile) {
      rs.push(
        `This outlet is already redeemed with mobile ${maskMobile(ex.boundMobile)}; the file's mobile ${maskMobile(r.mobile)} would block its next OTP. Not applied — correct the file or leave the mobile blank.`,
      );
    }
    const owner = boundOwner.get(r.mobile);
    if (owner && owner.key !== r.outletCodeKey) {
      rs.push(
        `Mobile ${maskMobile(r.mobile)} is already bound to outlet ${owner.code} in this campaign (one mobile redeems for one outlet), so this outlet's OTP could never be sent. Not applied.`,
      );
    }
    if (rs.length) conflictReasons.set(r.outletCodeKey, rs);
  }
  const shared = sharedMobileReasons(rows, existingByKey, mobileHolders, new Set(conflictReasons.keys()), boundOwner);

  const out: ClassifiedScratchOutletUpload = { newRows: [], updateRows: [], unchangedRows: [], conflictRows: [], rejectedRows: [] };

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

    const sharedReason = shared.get(r.outletCodeKey);
    if (sharedReason) reasons.push(sharedReason);
    reasons.push(...(conflictReasons.get(r.outletCodeKey) ?? []));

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
      mobile: r.mobile ?? ex?.uploadMobile ?? null,
      zone: r.zone ?? ex?.uploadZone ?? null,
    };

    if (sharedReason) {
      out.rejectedRows.push({ ...base, kind: 'REJECTED', changes: [], data: {} });
      continue;
    }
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
