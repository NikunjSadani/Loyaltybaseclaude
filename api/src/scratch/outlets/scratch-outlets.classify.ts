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
 *
 * "Outlet beats + ISR mapping" (per-client switch, owner 2026-12-07 — `mapping: true` only; off = exactly as before):
 *   · Beat ID / Beat Name: blank keeps the current value.
 *   · ISR ID: must be an ACTIVE ISR (role SALES_ISR) of this brand — unknown / removed / inactive / not an ISR ⇒ the
 *     row is REJECTED with the reason (never applied half-mapped: a wrong mapping would block the right reps from
 *     redeeming, and silently dropping it would leave the outlet open to everyone). Blank keeps; NONE removes.
 *   · New outlet ref (the id of a rep-added outlet with NO ID): gives that outlet this row's Outlet ID. The ref must be
 *     a blank-ID outlet of this campaign (or already carry exactly this ID — a re-upload is UNCHANGED); an ID already
 *     used by ANOTHER outlet of the campaign is a CONFLICT (two outlets are never merged by an upload).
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
  /** Mapping columns (optional so callers / tests without the switch need not set them). */
  beatId?: string | null;
  beatName?: string | null;
  mappedSalesUserId?: string | null;
  /** Gifsy "same shop as X" (no-ID outlet) — such an outlet is not given an ID by upload until Gifsy undoes it. */
  tdsSameAsOutletId?: string | null;
}

/** An "ISR ID" of the file resolved against the tenant's sales users: the SalesUser + a label, or why it can't map. */
export type IsrResolution = { salesUserId: string; label: string } | { error: string };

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
  beatId?: string | null;
  beatName?: string | null;
  mappedSalesUserId?: string | null;
  /** New outlet ref: the blank-ID outlet gets its real Outlet ID. */
  outletCode?: string;
  outletCodeKey?: string;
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
  /**
   * UPDATE only: the list mobile changes (`from` = the stored one, null when it had none; `to` = the file's). The OTP of
   * the outlet's next redemption goes to `to` — listed loudly in the preview and audited per outlet on confirm.
   */
  mobileChange: { from: string | null; to: string } | null;
  /** Mapping switch on: the values the outlet will have (row value, else the stored one). */
  beatId?: string | null;
  beatName?: string | null;
  /** The mapped ISR's label (code · name), null = unmapped. */
  isr?: string | null;
  newOutletRef?: string | null;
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
  /** The client's "Outlet beats + ISR mapping" switch. Off ⇒ the mapping fields below are ignored. */
  mapping?: boolean;
  /** Outlets of THIS campaign by id, for the file's "New outlet ref" values. */
  existingByRef?: Map<string, ExistingScratchOutlet>;
  /** The file's ISR IDs, keyed by upper(trim(code)). */
  isrByCode?: Map<string, IsrResolution>;
  /** Labels of the ISRs the file's existing outlets are mapped to now (SalesUser.id → "code · name"). */
  isrLabelById?: Map<string, string>;
}

/** The ISR-ID key (employee codes match ignoring case and surrounding spaces). */
export const isrCodeKeyOf = (code: string): string => code.trim().toUpperCase();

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
  idKey: (r: ParsedScratchOutletRow) => string,
): Map<string, string> {
  const fileRowsByMobile = new Map<string, ParsedScratchOutletRow[]>();
  for (const r of rows) if (r.mobile) fileRowsByMobile.set(r.mobile, [...(fileRowsByMobile.get(r.mobile) ?? []), r]);
  const fileRowByKey = new Map(rows.map((r) => [idKey(r), r]));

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
      const rk = idKey(r);
      if (!r.mobile || reasons.has(rk)) continue;
      const inFile = (fileRowsByMobile.get(r.mobile) ?? []).filter((x) => idKey(x) !== rk);
      const bound = boundOwner.get(r.mobile);
      const inCampaign = (keptByMobile.get(r.mobile) ?? []).filter(
        // the outlet itself is not "another" outlet; an outlet the mobile is BOUND to is already a CONFLICT reason
        (x) => x.key !== rk && !(bound && bound.key === x.key),
      );
      if (!inFile.length && !inCampaign.length) continue;
      const parts: string[] = [];
      if (inFile.length) {
        const rowsLabel = `${plural(inFile.length, 'row', 'rows')} ${inFile.map((x) => x.rowNumber).join(', ')}`;
        const codesLabel = `${plural(inFile.length, 'outlet', 'outlets')} ${inFile.map((x) => x.outletCode || '(new, no ID yet)').join(', ')}`;
        parts.push(`used on ${rowsLabel} (${codesLabel}) of this file`);
      }
      if (inCampaign.length) {
        parts.push(`already the list mobile of ${plural(inCampaign.length, 'outlet', 'outlets')} ${inCampaign.map((x) => x.code || '(new, no ID yet)').join(', ')} in this campaign`);
      }
      reasons.set(
        rk,
        `Mobile ${maskMobile(r.mobile)} is ${parts.join(' and ')} — a list mobile can belong to only one outlet. Not applied — give each outlet its own mobile, or leave the mobile blank.`,
      );
      notApplied.add(rk);
      grew = true;
    }
    if (!grew) break;
  }
  return reasons;
}

/**
 * Mapping switch: resolve each row's target outlet (by "New outlet ref" or by Outlet ID) and the rows that can't be
 * applied because of the ref or the ISR ID. `idKey` = the identity used for the mobile rules — the TARGET outlet's
 * stored key (the synthetic key of a blank-ID outlet), so a ref row is judged as that outlet.
 */
function resolveMappingRows(input: ClassifyInput) {
  const { rows, existingByKey } = input;
  const target = new Map<ParsedScratchOutletRow, ExistingScratchOutlet | null>();
  const assignsId = new Set<ParsedScratchOutletRow>();
  const pre = new Map<ParsedScratchOutletRow, { kind: 'REJECTED' | 'CONFLICT'; reasons: string[] }>();
  for (const r of rows) {
    let ex = existingByKey.get(r.outletCodeKey) ?? null;
    const rejected: string[] = [];
    const conflict: string[] = [];
    if (input.mapping && r.newOutletRef) {
      const byRef = input.existingByRef?.get(r.newOutletRef) ?? null;
      if (!byRef) {
        rejected.push(`New outlet ref "${r.newOutletRef}" is not an outlet of this campaign — copy the ref from this campaign's outlet list.`);
        ex = null;
      } else if (!byRef.outletCode && byRef.tdsSameAsOutletId) {
        rejected.push(
          `New outlet ref "${r.newOutletRef}": Gifsy marked this new outlet as the same shop as another outlet — its prizes are recorded there. Not applied — ask Gifsy to undo "same shop" first.`,
        );
        ex = null;
      } else if (byRef.outletCode) {
        if (byRef.outletCodeKey === r.outletCodeKey) ex = byRef;
        else {
          rejected.push(`New outlet ref "${r.newOutletRef}" already has Outlet ID ${byRef.outletCode} — an outlet's ID is given once. Remove the ref from this row.`);
          ex = null;
        }
      } else if (ex) {
        conflict.push(
          `Outlet ID ${r.outletCode} already belongs to another outlet of this campaign — the new outlet (ref ${r.newOutletRef}) can't take it (two outlets are never merged by an upload). Not applied — give the new outlet a different ID, or remove this row.`,
        );
        ex = null;
      } else {
        ex = byRef;
        assignsId.add(r);
      }
    }
    if (input.mapping && r.isr?.kind === 'set') {
      const res = input.isrByCode?.get(isrCodeKeyOf(r.isr.code));
      if (!res) rejected.push(`ISR ID "${r.isr.code}" is not a sales user of this brand. Not applied — fix the ISR ID, or leave it blank.`);
      else if ('error' in res) rejected.push(res.error);
    }
    target.set(r, ex);
    if (rejected.length) pre.set(r, { kind: 'REJECTED', reasons: [...rejected, ...conflict] });
    else if (conflict.length) pre.set(r, { kind: 'CONFLICT', reasons: conflict });
  }
  const idKey = (r: ParsedScratchOutletRow): string => {
    if (pre.has(r) && r.newOutletRef) return `ref:${r.newOutletRef}`;
    return target.get(r)?.outletCodeKey ?? r.outletCodeKey;
  };
  return { target, assignsId, pre, idKey };
}

export function classifyScratchOutletRows(input: ClassifyInput): ClassifiedScratchOutletUpload {
  const { rows, portalByKey, mobileHolders } = input;
  const mapping = input.mapping === true;
  const { target, assignsId, pre, idKey } = resolveMappingRows(input);

  const boundOwner = new Map<string, { key: string; code: string }>();
  for (const h of mobileHolders) if (h.boundMobile) boundOwner.set(h.boundMobile, { key: h.outletCodeKey, code: h.outletCode });

  // M4 / D4 conflicts on the list mobile (decided first: a conflicting row keeps its stored list mobile).
  const conflictReasons = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.mobile) continue;
    const ex = target.get(r) ?? null;
    const rs: string[] = [];
    if (ex?.boundMobile && ex.boundMobile !== r.mobile) {
      rs.push(
        `This outlet is already redeemed with mobile ${maskMobile(ex.boundMobile)}; the file's mobile ${maskMobile(r.mobile)} would block its next OTP. Not applied — correct the file or leave the mobile blank.`,
      );
    }
    const owner = boundOwner.get(r.mobile);
    if (owner && owner.key !== idKey(r)) {
      rs.push(
        `Mobile ${maskMobile(r.mobile)} is already bound to outlet ${owner.code || '(new, no ID yet)'} in this campaign (one mobile redeems for one outlet), so this outlet's OTP could never be sent. Not applied.`,
      );
    }
    if (rs.length) conflictReasons.set(idKey(r), rs);
  }
  // Existing outlets the mobile rules must see under their stored key (a ref row's target is a blank-ID outlet).
  const existingForMobiles = new Map(input.existingByKey);
  for (const ex of target.values()) if (ex) existingForMobiles.set(ex.outletCodeKey, ex);
  const notAppliedUpFront = new Set([...conflictReasons.keys(), ...[...pre.keys()].map(idKey)]);
  const shared = sharedMobileReasons(rows, existingForMobiles, mobileHolders, notAppliedUpFront, boundOwner, idKey);

  const out: ClassifiedScratchOutletUpload = { newRows: [], updateRows: [], unchangedRows: [], conflictRows: [], rejectedRows: [] };

  for (const r of rows) {
    const ex = target.get(r) ?? null;
    const rk = idKey(r);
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

    const preReason = pre.get(r);
    if (preReason) reasons.push(...preReason.reasons);
    const sharedReason = shared.get(rk);
    if (sharedReason) reasons.push(sharedReason);
    reasons.push(...(conflictReasons.get(rk) ?? []));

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
      mobileChange: null as ClassifiedScratchOutletRow['mobileChange'],
      ...(mapping
        ? {
            beatId: r.beatId ?? ex?.beatId ?? null,
            beatName: r.beatName ?? ex?.beatName ?? null,
            isr: isrLabelOf(r, ex, input),
            newOutletRef: r.newOutletRef ?? null,
          }
        : {}),
    };

    if (sharedReason || preReason?.kind === 'REJECTED') {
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
          ...(mapping ? { beatId: r.beatId ?? null, beatName: r.beatName ?? null, mappedSalesUserId: isrTargetOf(r, input) ?? null } : {}),
        },
      });
      continue;
    }

    const data: ScratchOutletWriteData = {};
    const changes: string[] = [];
    let mobileChange: ClassifiedScratchOutletRow['mobileChange'] = null;
    if (assignsId.has(r)) {
      data.outletCode = r.outletCode;
      data.outletCodeKey = r.outletCodeKey;
      changes.push(`Outlet ID set to ${r.outletCode} (a new outlet a rep added without an ID)`);
    }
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
      mobileChange = { from: ex.uploadMobile, to: r.mobile };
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
    if (mapping) {
      if (r.beatId && r.beatId !== ex.beatId) {
        data.beatId = r.beatId;
        changes.push(ex.beatId ? `Beat ID "${ex.beatId}" → "${r.beatId}"` : `Beat ID set to "${r.beatId}"`);
      }
      if (r.beatName && r.beatName !== ex.beatName) {
        data.beatName = r.beatName;
        changes.push(ex.beatName ? `Beat Name "${ex.beatName}" → "${r.beatName}"` : `Beat Name set to "${r.beatName}"`);
      }
      const nowIsr = ex.mappedSalesUserId ?? null;
      const fromLabel = nowIsr ? (input.isrLabelById?.get(nowIsr) ?? 'a removed sales user') : null;
      if (r.isr?.kind === 'clear' && nowIsr) {
        data.mappedSalesUserId = null;
        changes.push(`ISR ${fromLabel} removed — anyone in the sales team can now give this outlet cards`);
      } else if (r.isr?.kind === 'set') {
        const to = isrTargetOf(r, input);
        if (to && to !== nowIsr) {
          data.mappedSalesUserId = to;
          const toLabel = isrLabelOf(r, ex, input);
          changes.push(fromLabel ? `ISR ${fromLabel} → ${toLabel}` : `Mapped to ISR ${toLabel} — only they or their managers can give it cards`);
        }
      }
    }
    if (changes.length) out.updateRows.push({ ...base, kind: 'UPDATE', changes, data, mobileChange });
    else out.unchangedRows.push({ ...base, kind: 'UNCHANGED', changes: [], data: {} });
  }
  return out;
}

/** The SalesUser id a row's "ISR ID" resolves to (undefined = keep / clear / unresolved). */
function isrTargetOf(r: ParsedScratchOutletRow, input: ClassifyInput): string | undefined {
  if (r.isr?.kind !== 'set') return undefined;
  const res = input.isrByCode?.get(isrCodeKeyOf(r.isr.code));
  return res && 'salesUserId' in res ? res.salesUserId : undefined;
}

/** The ISR the outlet will be mapped to after this row, as a label (null = unmapped). */
function isrLabelOf(r: ParsedScratchOutletRow, ex: ExistingScratchOutlet | null, input: ClassifyInput): string | null {
  if (r.isr?.kind === 'clear') return null;
  if (r.isr?.kind === 'set') {
    const res = input.isrByCode?.get(isrCodeKeyOf(r.isr.code));
    return res && 'label' in res ? res.label : r.isr.code;
  }
  const now = ex?.mappedSalesUserId ?? null;
  return now ? (input.isrLabelById?.get(now) ?? 'a removed sales user') : null;
}
