/**
 * 194R "record now, carry over" (owner 2026-12-08, "Outlet beats + ISR mapping" — Pladis). TENANT-SCOPED.
 *
 * A rep-added outlet with NO ID yet is recorded in Off-portal payments under its internal reference `NOID-<id>`
 * (off-portal-recorder.service.ts → `noIdTdsRef`), so its 194R is never missed. Three moves re-key those register rows
 * + the outlet's off-portal payee — always INSIDE the caller's transaction, under the register's per-client lock, each
 * outlet with ONE audit row holding a full before-snapshot:
 *
 *  - ID_GIVEN   head office gives the outlet its real ID (outlet-list upload "New outlet ref") — NOID → the real ID
 *               (batched across every outlet of the upload: one portal resolve, one row read, grouped writes, one
 *               auditLog.createMany — `carryOverManyNoIdTds`);
 *  - SAME_SHOP  Gifsy: "this new outlet is the same shop as X" — NOID → X's ID (later prizes follow, see recorder);
 *  - UNDO       Gifsy: "undo wrong ID" / undo same-shop — back to NOID from that snapshot (`undoCarryOverTds`).
 *
 * PAN rules (owner decision a): ONLY rows dated in the CURRENT (open) financial year are re-resolved against the portal
 * — on-portal, portal PAN, `panNumber = filePan ?? portalPan`, the register's PAN / payee flags (NEW_PAYEE,
 * PORTAL_PAN_USED, NO_PAN, FILE_PAN_ONLY, PAN_MISMATCH) and NAME_DIFFERS recomputed exactly like its own upload. Rows of
 * an EARLIER financial year are only re-keyed (PAN / on-portal / those flags stay as recorded — that year's 194R is
 * filed). On EVERY moved row the flags that described the OLD key's history (DUPLICATE, POSSIBLE_DUPLICATE,
 * PAID_ON_PORTAL, PORTAL_UNPAID — acknowledged at recording against that key) are dropped; the audit keeps them.
 * 2+ portal matches (codes differing only in case) ⇒ no PAN is guessed for any row; the NOID payee is snapshotted and
 * removed (it would be orphaned under a key no row uses) and listed loudly (re-audit N3).
 * Money: no amount, section, method, date, UTR or void is ever written and no TdsDeductionEntry is touched; only the
 * payee / PAN linkage changes, so these prizes count in that PAN's FY total for every LATER calculation. Rows whose TDS
 * method is already set (TDS worked out / deposited) are counted and reported loudly — their past TDS is NOT redone.
 * Lock order: outlet-upload lock (callers) → register lock; payout imports take only the register lock ⇒ no cycle.
 */
import type { Prisma } from '@prisma/client';
import { outletKeyOf } from '../../off-portal-payments/off-portal-payments.parse';
import { namesAgree, resolvePortalOutlets, type PortalOutletMatch } from '../../off-portal-payments/off-portal-payments.service';
import { financialYear } from '../../tds/tds.helpers';
import { noIdTdsRef } from '../outlets/outlet-mapping';
import { registerLockKey } from './off-portal-recorder.service';
import { resolveScratchPayee } from './scratch-tds.rules';

type Tx = Prisma.TransactionClient;
export type CarryOverKind = 'ID_GIVEN' | 'SAME_SHOP';
export const CARRY_OVER_AUDIT = 'ScratchOutletTdsCarryOver';
export const CARRY_OVER_UNDO_AUDIT = 'ScratchOutletTdsCarryOverUndo';

/** Register PAN / payee flags (recomputed on re-checked rows). */
const RESOLUTION_FLAGS = ['NEW_PAYEE', 'PORTAL_PAN_USED', 'NO_PAN', 'FILE_PAN_ONLY', 'PAN_MISMATCH', 'NAME_DIFFERS'];
/** Flags that describe the OLD key's payments (duplicates / portal payouts of that key) — dropped on every move. */
export const KEY_DEPENDENT_FLAGS = ['DUPLICATE', 'POSSIBLE_DUPLICATE', 'PAID_ON_PORTAL', 'PORTAL_UNPAID'];
const CHUNK = 1000;

export interface RowSnapshot {
  id: string;
  outletCode: string;
  outletCodeKey: string;
  panNumber: string | null;
  portalPan: string | null;
  onPortalAtUpload: boolean;
  flags: unknown;
  paymentDate?: string;
  /** Carry-over only: true = this row was re-checked (PAN / on-portal written), false = only re-keyed (re-audit S1). */
  reChecked?: boolean;
  /** Carry-over only: the PAN / portal PAN / on-portal it WROTE on a re-checked row (undo detects hand fixes — N5). */
  wrote?: { panNumber: string | null; portalPan: string | null; onPortalAtUpload: boolean } | null;
}
export interface PayeeSnapshot {
  outletCode: string;
  outletCodeKey: string;
  name: string;
  phone: string | null;
  panNumber: string | null;
  bankAccountNumber: string | null;
  ifsc: string | null;
  upiId: string | null;
  createdById: string | null;
}
export interface FyEffect {
  fy: string;
  quarters: string[];
  rows: number;
  amountPaise: string;
  /** true = current financial year: PAN / on-portal re-checked; false = earlier year: only re-keyed. */
  panReChecked: boolean;
}
export interface NoIdCarryOverResult {
  registerRows: number;
  movedAmountPaise: string;
  payee: 'MOVED' | 'KEPT_EXISTING' | 'DROPPED_ON_PORTAL' | 'DROPPED_AMBIGUOUS' | 'NONE';
  /** KEPT_EXISTING: fields of the real ID's payee that were empty and were filled from the new outlet's payee (S5). */
  payeeFilled?: Record<string, string>;
  /** KEPT_EXISTING: fields where the two payees DIFFER (the real ID's value kept) — check them (S5, loud). */
  payeeDiffers?: string[];
  /** The PAN linkage of the re-checked (current-FY) rows. */
  pan: 'PORTAL_PAN' | 'NO_PAN' | 'AMBIGUOUS';
  onPortal: boolean;
  /** The portal outlet the ID resolved to (null: not on the portal / ambiguous) and its owner's PAN. */
  portalOutletCode: string | null;
  portalPan: string | null;
  fys: FyEffect[];
  /** Rows whose TDS method was already set (TDS worked out / deposited): counted, past TDS NOT redone (loud). */
  alreadyWorkedOut: { rows: number; amountPaise: string };
  ambiguous?: string;
}

const ROW_SELECT = {
  id: true,
  outletCode: true,
  outletCodeKey: true,
  outletName: true,
  panNumber: true,
  portalPan: true,
  filePan: true,
  onPortalAtUpload: true,
  flags: true,
  paymentDate: true,
  amountPaise: true,
  tdsMethodology: true,
} as const;
type RowIn = { id: string; outletCode: string; outletCodeKey: string; outletName: string; panNumber: string | null; portalPan: string | null; filePan: string | null; onPortalAtUpload: boolean; flags: unknown; paymentDate: Date; amountPaise: bigint; tdsMethodology: unknown };
const PAYEE_SELECT = { id: true, outletCode: true, outletCodeKey: true, name: true, phone: true, panNumber: true, bankAccountNumber: true, ifsc: true, upiId: true, createdById: true } as const;

/** PURE: the register's PAN / payee flags for one row (the register's own upload rules — analyse()). */
export function registerPanFlags(a: { onPortal: boolean; ownerExists: boolean; filePan: string | null; portalPan: string | null }): string[] {
  const out: string[] = [];
  const panNumber = a.filePan ?? a.portalPan;
  if (!a.onPortal) out.push('NEW_PAYEE');
  if (a.filePan && a.portalPan && a.filePan !== a.portalPan) out.push('PAN_MISMATCH');
  // Register: a file PAN where the portal OWNER record exists but has no PAN.
  if (a.filePan && a.ownerExists && !a.portalPan) out.push('FILE_PAN_ONLY');
  if (!a.filePan && a.portalPan) out.push('PORTAL_PAN_USED');
  if (!panNumber) out.push('NO_PAN');
  return out;
}

/** "Q1" (Apr–Jun) … "Q4" (Jan–Mar) of a payment date, in IST. */
export function fyQuarterOf(d: Date): string {
  const m = new Date(d.getTime() + 330 * 60_000).getUTCMonth(); // IST month, 0 = Jan
  return m >= 3 && m <= 5 ? 'Q1' : m >= 6 && m <= 8 ? 'Q2' : m >= 9 ? 'Q3' : 'Q4';
}

const strFlags = (flags: unknown): string[] => (Array.isArray(flags) ? flags : []).filter((f): f is string => typeof f === 'string');
const withoutKeyFlags = (flags: unknown): string[] => strFlags(flags).filter((f) => !KEY_DEPENDENT_FLAGS.includes(f));

/** Batched writes: rows needing the same data are updated together (one updateMany per distinct value set). */
async function writeGrouped(tx: Tx, clientId: string, updates: Array<{ id: string; data: Prisma.OffPortalPaymentUpdateManyMutationInput }>) {
  const groups = new Map<string, { ids: string[]; data: Prisma.OffPortalPaymentUpdateManyMutationInput }>();
  for (const u of updates) {
    const k = JSON.stringify(u.data);
    const g = groups.get(k) ?? { ids: [], data: u.data };
    g.ids.push(u.id);
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    for (let i = 0; i < g.ids.length; i += CHUNK) {
      await tx.offPortalPayment.updateMany({ where: { clientId, id: { in: g.ids.slice(i, i + CHUNK) } }, data: g.data });
    }
  }
}

function fyEffects(rows: Array<{ paymentDate: Date; amountPaise: bigint }>, currentFy: string): FyEffect[] {
  const by = new Map<string, { q: Set<string>; n: number; paise: bigint }>();
  for (const r of rows) {
    const fy = financialYear(r.paymentDate).fyLabel;
    const e = by.get(fy) ?? { q: new Set<string>(), n: 0, paise: 0n };
    e.q.add(fyQuarterOf(r.paymentDate));
    e.n++;
    e.paise += r.amountPaise;
    by.set(fy, e);
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([fy, e]) => ({ fy, quarters: [...e.q].sort(), rows: e.n, amountPaise: e.paise.toString(), panReChecked: fy === currentFy }));
}

const snapOf = (r: RowIn): RowSnapshot => ({
  id: r.id,
  outletCode: r.outletCode,
  outletCodeKey: r.outletCodeKey,
  panNumber: r.panNumber,
  portalPan: r.portalPan,
  onPortalAtUpload: r.onPortalAtUpload,
  flags: r.flags,
  paymentDate: r.paymentDate.toISOString(),
});

/** Who did it, for every carry-over / undo audit row (owner 2026-12-08, S4). */
export interface CarryOverActor {
  actorId: string;
  actorRole?: string | null;
  assumed?: boolean;
}

export interface CarryOverItem {
  outletId: string;
  newCode: string;
  kind?: CarryOverKind;
  sameAsOutletId?: string;
  reason?: string;
}

/**
 * NOID → real Outlet IDs, for MANY outlets at once (S6 — an upload giving 300 outlets their IDs costs one portal
 * resolve, one row read, grouped writes and one auditLog.createMany). Returns each outlet's result, in input order.
 */
export async function carryOverManyNoIdTds(
  tx: Tx,
  a: { clientId: string; campaignId: string; uploadId?: string | null; now?: Date; items: CarryOverItem[] } & CarryOverActor,
): Promise<NoIdCarryOverResult[]> {
  if (!a.items.length) return [];
  const now = a.now ?? new Date();
  const currentFy = financialYear(now);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${registerLockKey(a.clientId)}))`;

  const items = a.items.map((it) => ({ ...it, ref: noIdTdsRef(it.outletId), newKey: outletKeyOf(it.newCode) }));
  const portal = await resolvePortalOutlets(tx, a.clientId, [...new Set(items.map((i) => i.newKey))]);
  const rowsByKey = new Map<string, RowIn[]>();
  const refKeys = items.map((i) => i.ref.key);
  for (let i = 0; i < refKeys.length; i += CHUNK) {
    const rows = (await tx.offPortalPayment.findMany({ where: { clientId: a.clientId, outletCodeKey: { in: refKeys.slice(i, i + CHUNK) } }, select: ROW_SELECT })) as RowIn[];
    for (const r of rows) rowsByKey.set(r.outletCodeKey, [...(rowsByKey.get(r.outletCodeKey) ?? []), r]);
  }
  const payees = new Map<string, PayeeSnapshot & { id: string }>();
  const payeeKeys = [...refKeys, ...items.map((i) => i.newKey)];
  for (let i = 0; i < payeeKeys.length; i += CHUNK) {
    const found = await tx.offPortalPayee.findMany({ where: { clientId: a.clientId, outletCodeKey: { in: payeeKeys.slice(i, i + CHUNK) } }, select: PAYEE_SELECT });
    for (const p of found) payees.set(p.outletCodeKey, p);
  }

  const updates: Array<{ id: string; data: Prisma.OffPortalPaymentUpdateManyMutationInput }> = [];
  const audits: Prisma.AuditLogCreateManyInput[] = [];
  const results: NoIdCarryOverResult[] = [];
  for (const it of items) {
    const kind = it.kind ?? 'ID_GIVEN';
    const matches: PortalOutletMatch[] = portal.get(it.newKey) ?? [];
    const res = resolveScratchPayee(it.newCode, matches);
    const resolved = 'ambiguous' in res ? null : res;
    const match = resolved?.onPortal ? (matches[0] ?? null) : null;
    const rows = rowsByKey.get(it.ref.key) ?? [];
    const stored: string[] = [];
    const rowSnaps: RowSnapshot[] = [];
    for (const row of rows) {
      const thisFy = row.paymentDate.getTime() >= currentFy.start.getTime();
      if (!resolved || !thisFy) {
        stored.push(it.newCode);
        rowSnaps.push({ ...snapOf(row), reChecked: false, wrote: null });
        updates.push({ id: row.id, data: { outletCode: it.newCode, outletCodeKey: it.newKey, flags: withoutKeyFlags(row.flags) as Prisma.InputJsonValue } });
        continue;
      }
      const keep = withoutKeyFlags(row.flags).filter((f) => !RESOLUTION_FLAGS.includes(f));
      const flags = [...keep, ...registerPanFlags({ onPortal: resolved.onPortal, ownerExists: !!match?.partner, filePan: row.filePan, portalPan: resolved.portalPan })];
      if (match && !namesAgree(row.outletName, [match.name, match.partner?.businessName, match.partner?.ownerName])) flags.push('NAME_DIFFERS');
      stored.push(resolved.outletCode);
      rowSnaps.push({ ...snapOf(row), reChecked: true, wrote: { panNumber: row.filePan ?? resolved.portalPan, portalPan: resolved.portalPan, onPortalAtUpload: resolved.onPortal } });
      updates.push({
        id: row.id,
        data: {
          outletCode: resolved.outletCode,
          outletCodeKey: it.newKey,
          onPortalAtUpload: resolved.onPortal,
          portalPan: resolved.portalPan,
          panNumber: row.filePan ?? resolved.portalPan,
          flags: flags as Prisma.InputJsonValue,
        },
      });
    }

    // Payee.
    let payee: NoIdCarryOverResult['payee'] = 'NONE';
    const refPayee = payees.get(it.ref.key) ?? null;
    let payeeBefore: PayeeSnapshot | null = null;
    // The payee under the real ID BEFORE this move (re-audit B1): undo must never touch another shop's payee.
    const underId = payees.get(it.newKey) ?? null;
    const payeeUnderIdBefore: PayeeSnapshot | null = underId ? (({ id: _i, ...rest }) => rest)(underId) : null;
    let payeeFilled: Record<string, string> | undefined;
    let payeeDiffers: string[] | undefined;
    if (refPayee) {
      const { id: refPayeeId, ...snap } = refPayee;
      payeeBefore = snap;
      if (!resolved) {
        await tx.offPortalPayee.delete({ where: { id: refPayeeId } });
        payee = 'DROPPED_AMBIGUOUS';
      } else if (resolved.onPortal) {
        await tx.offPortalPayee.delete({ where: { id: refPayeeId } });
        payee = 'DROPPED_ON_PORTAL';
      } else if (underId) {
        // S5: fill the real ID's EMPTY payee fields from the new outlet's payee; list the fields that differ.
        const fill: Record<string, string> = {};
        const differs: string[] = [];
        for (const f of ['phone', 'panNumber', 'bankAccountNumber', 'ifsc', 'upiId'] as const) {
          const mine = snap[f];
          const theirs = underId[f];
          if (mine && !theirs) fill[f] = mine;
          else if (mine && theirs && mine !== theirs) differs.push(f);
        }
        if (Object.keys(fill).length) await tx.offPortalPayee.update({ where: { id: underId.id }, data: fill });
        payeeFilled = fill;
        payeeDiffers = differs;
        await tx.offPortalPayee.delete({ where: { id: refPayeeId } });
        payee = 'KEPT_EXISTING';
      } else {
        await tx.offPortalPayee.update({ where: { id: refPayeeId }, data: { outletCode: it.newCode, outletCodeKey: it.newKey } });
        payees.set(it.newKey, { ...refPayee, outletCode: it.newCode, outletCodeKey: it.newKey });
        payee = 'MOVED';
      }
    }
    const worked = rows.filter((r) => r.tdsMethodology != null);
    const result: NoIdCarryOverResult = {
      registerRows: rows.length,
      movedAmountPaise: rows.reduce((s, r) => s + r.amountPaise, 0n).toString(),
      payee,
      pan: !resolved ? 'AMBIGUOUS' : resolved.panNumber ? 'PORTAL_PAN' : 'NO_PAN',
      onPortal: !!resolved?.onPortal,
      portalOutletCode: resolved?.onPortal ? resolved.outletCode : null,
      portalPan: resolved?.portalPan ?? null,
      fys: fyEffects(rows, currentFy.fyLabel),
      alreadyWorkedOut: { rows: worked.length, amountPaise: worked.reduce((s, r) => s + r.amountPaise, 0n).toString() },
      ...('ambiguous' in res ? { ambiguous: res.ambiguous } : {}),
      ...(payeeFilled ? { payeeFilled } : {}),
      ...(payeeDiffers ? { payeeDiffers } : {}),
    };
    results.push(result);
    audits.push({
      actorId: a.actorId,
      action: 'UPDATE',
      entityType: CARRY_OVER_AUDIT,
      entityId: it.outletId,
      oldValues: { outletCode: it.ref.code, outletCodeKey: it.ref.key, rows: rowSnaps, payee: payeeBefore, payeeUnderIdBefore } as unknown as Prisma.InputJsonValue,
      newValues: {
        kind,
        outletCode: it.newCode,
        outletCodeKey: it.newKey,
        // The spellings actually stored on the rows (re-checked rows take the portal's spelling).
        storedSpellings: [...new Set(stored)],
        droppedKeyFlags: KEY_DEPENDENT_FLAGS,
        ...result,
        amountsChanged: false,
      } as unknown as Prisma.InputJsonValue,
      metadata: {
        clientId: a.clientId,
        campaignId: a.campaignId,
        uploadId: a.uploadId ?? null,
        reason: it.reason ?? (kind === 'ID_GIVEN' ? 'NO_ID_OUTLET_GIVEN_ITS_ID' : 'SAME_SHOP'),
        actorRole: a.actorRole ?? null,
        assumed: a.assumed === true,
        ...(it.sameAsOutletId ? { sameAsOutletId: it.sameAsOutletId } : {}),
      } as Prisma.InputJsonValue,
    });
  }
  await writeGrouped(tx, a.clientId, updates);
  for (let i = 0; i < audits.length; i += 500) await tx.auditLog.createMany({ data: audits.slice(i, i + 500) });
  return results;
}

/** One outlet (SAME_SHOP, tests) — `carryOverManyNoIdTds` with a single item. */
export async function carryOverNoIdTds(
  tx: Tx,
  a: { clientId: string; campaignId: string; outletId: string; newCode: string; uploadId?: string | null; kind?: CarryOverKind; sameAsOutletId?: string; reason?: string; now?: Date } & CarryOverActor,
): Promise<NoIdCarryOverResult> {
  const [r] = await carryOverManyNoIdTds(tx, { ...a, items: [{ outletId: a.outletId, newCode: a.newCode, kind: a.kind, sameAsOutletId: a.sameAsOutletId, reason: a.reason }] });
  return r;
}

/** How many register rows (and ₹) a no-ID outlet has under its NOID reference — for the upload preview warning. */
export async function noIdTdsTotals(db: Pick<Tx, 'offPortalPayment'>, clientId: string, outletIds: string[]): Promise<Map<string, { rows: number; amountPaise: bigint }>> {
  const out = new Map<string, { rows: number; amountPaise: bigint }>();
  if (!outletIds.length) return out;
  const keyToId = new Map(outletIds.map((id) => [noIdTdsRef(id).key, id]));
  const keys = [...keyToId.keys()];
  const rows: Array<{ outletCodeKey: string; amountPaise: bigint }> = [];
  for (let i = 0; i < keys.length; i += CHUNK) {
    rows.push(...(await db.offPortalPayment.findMany({ where: { clientId, outletCodeKey: { in: keys.slice(i, i + CHUNK) } }, select: { outletCodeKey: true, amountPaise: true } })));
  }
  for (const r of rows) {
    const id = keyToId.get(r.outletCodeKey)!;
    const e = out.get(id) ?? { rows: 0, amountPaise: 0n };
    e.rows++;
    e.amountPaise += r.amountPaise;
    out.set(id, e);
  }
  return out;
}

export interface UndoResult {
  restoredRows: number;
  /**
   * Snapshot rows that are no longer under the carried-over key (re-keyed by hand since) — left alone, listed. A row
   * VOIDED since but still under that key is restored like any other (its audit trail stays with the outlet).
   */
  notRestored: string[];
  /** Rows recorded for this outlet AFTER the carry-over — moved back to NOID (not on the portal, no PAN). */
  laterRows: number;
  /** What happened to the payee under the carried-over ID. */
  payee: 'MOVED_BACK' | 'COPIED_BACK' | 'RESTORED' | 'LEFT_ALONE' | 'NONE';
  /** Register rows still under the carried-over ID after the undo (other outlets' payments) — left there (N4). */
  rowsLeftUnderId: number;
  fys: FyEffect[];
  /** Rows moved back whose TDS was already worked out (method set) — past TDS not redone (re-audit S3). */
  alreadyWorkedOut: { rows: number; amountPaise: string };
  /** Rows whose PAN / on-portal was changed by hand after the carry-over — the undo overwrote them (N5, loud). */
  handFixedOverwritten: string[];
  /** Loud notes for the screen + audit (payee left alone, payee still holding this outlet's details, …). */
  notes: string[];
  /**
   * Later rows of a CLOSED financial year: moved back to NOID but they KEEP the PAN / on-portal the wrong ID gave them
   * (owner 2026-12-08: the closed-year rule applies to undo too) — listed so a filed return can be corrected by hand.
   */
  closedYearRowsKeptPan: string[];
}

/**
 * Reverse ONE carry-over (its audit row) back to the outlet's NOID reference, inside the caller's transaction (re-audit
 * 2026-12-08):
 *  - snapshot rows still under the carried-over key get back EXACTLY the fields the carry-over wrote (S1 / S2): key,
 *    code, flags always; PAN / portal PAN / on-portal only for the rows it re-checked. A row whose PAN / on-portal was
 *    changed by hand since is overwritten and LISTED (N5). Old audits without the per-row marker fall back to the FY rule;
 *  - rows recorded for this outlet's cards since then under that key move back to NOID as "not on the portal";
 *  - the payee under the carried-over ID is touched ONLY when the carry-over moved ours there (MOVED), or there was no
 *    payee under the ID before and the one there now was created after the carry-over with this outlet's UPI (B1).
 *    Otherwise it is another shop's payee and is LEFT ALONE (said loudly). Ours with other rows still under the ID:
 *    copied back, kept, and a loud note "still holds the new outlet's details" (S4). A payee the carry-over removed is
 *    re-created from its snapshot; fields it filled into an existing payee are emptied again (only if unchanged).
 *  - audited with a snapshot of every value it overwrites (S4 of the first audit). No amount is touched.
 */
export async function undoCarryOverTds(
  tx: Tx,
  a: { clientId: string; campaignId: string; outletId: string; reason: string; carryOver: { id: string; oldValues: unknown; newValues: unknown; createdAt?: Date | null }; now?: Date } & CarryOverActor,
): Promise<UndoResult> {
  const ref = noIdTdsRef(a.outletId);
  const before = (a.carryOver.oldValues ?? {}) as { rows?: RowSnapshot[]; payee?: PayeeSnapshot | null; payeeUnderIdBefore?: PayeeSnapshot | null };
  const after = (a.carryOver.newValues ?? {}) as { outletCode?: string; outletCodeKey?: string; payee?: string; payeeFilled?: Record<string, string> };
  const toKey = after.outletCodeKey ?? '';
  const idLabel = after.outletCode ?? toKey;
  const currentFy = financialYear(a.now ?? new Date());
  const notes: string[] = [];
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${registerLockKey(a.clientId)}))`;

  const snap = before.rows ?? [];
  const live = snap.length ? ((await tx.offPortalPayment.findMany({ where: { clientId: a.clientId, id: { in: snap.map((r) => r.id) } }, select: ROW_SELECT })) as RowIn[]) : [];
  const liveById = new Map(live.filter((r) => r.outletCodeKey === toKey).map((r) => [r.id, r]));
  const restore = snap.filter((r) => liveById.has(r.id));
  const updates: Array<{ id: string; data: Prisma.OffPortalPaymentUpdateManyMutationInput }> = [];
  const handFixedOverwritten: string[] = [];
  for (const r of restore) {
    const now = liveById.get(r.id)!;
    const reChecked = r.reChecked ?? now.paymentDate.getTime() >= currentFy.start.getTime();
    if (reChecked && r.wrote && (now.panNumber !== r.wrote.panNumber || now.portalPan !== r.wrote.portalPan || now.onPortalAtUpload !== r.wrote.onPortalAtUpload)) {
      handFixedOverwritten.push(r.id);
    }
    updates.push({
      id: r.id,
      data: reChecked
        ? { outletCode: r.outletCode, outletCodeKey: r.outletCodeKey, panNumber: r.panNumber, portalPan: r.portalPan, onPortalAtUpload: r.onPortalAtUpload, flags: (r.flags ?? []) as Prisma.InputJsonValue }
        : { outletCode: r.outletCode, outletCodeKey: r.outletCodeKey, flags: (r.flags ?? []) as Prisma.InputJsonValue },
    });
  }
  if (handFixedOverwritten.length) {
    notes.push(`${handFixedOverwritten.length} row(s) had their PAN / on-portal changed by hand after the move — the undo put back the values from before the move. Check them in Off-portal payments.`);
  }
  // Rows recorded for this outlet's cards after the carry-over, under the carried-over key.
  const cards = await tx.scratchCard.findMany({ where: { clientId: a.clientId, redemption: { outletId: a.outletId }, offPortalPaymentId: { not: null } }, select: { offPortalPaymentId: true } });
  const snapIds = new Set(snap.map((r) => r.id));
  const laterIds = cards.map((c) => c.offPortalPaymentId!).filter((id) => !snapIds.has(id));
  const later = laterIds.length ? ((await tx.offPortalPayment.findMany({ where: { clientId: a.clientId, id: { in: laterIds }, outletCodeKey: toKey }, select: ROW_SELECT })) as RowIn[]) : [];
  for (const r of later) {
    const thisFy = r.paymentDate.getTime() >= currentFy.start.getTime();
    const keep = withoutKeyFlags(r.flags).filter((f) => !RESOLUTION_FLAGS.includes(f));
    updates.push({
      id: r.id,
      data: thisFy
        ? {
            outletCode: ref.code,
            outletCodeKey: ref.key,
            onPortalAtUpload: false,
            portalPan: null,
            panNumber: r.filePan ?? null,
            flags: [...keep, ...registerPanFlags({ onPortal: false, ownerExists: false, filePan: r.filePan, portalPan: null })] as Prisma.InputJsonValue,
          }
        : { outletCode: ref.code, outletCodeKey: ref.key, flags: withoutKeyFlags(r.flags) as Prisma.InputJsonValue },
    });
  }
  await writeGrouped(tx, a.clientId, updates);
  const closedYearRowsKeptPan = later.filter((r) => r.paymentDate.getTime() < currentFy.start.getTime()).map((r) => r.id);
  if (closedYearRowsKeptPan.length) {
    notes.push(
      `${closedYearRowsKeptPan.length} last-year row(s) keep the PAN the wrong ID gave them (a closed financial year is not changed) — correct a filed return manually if needed.`,
    );
  }

  // ── Payee (re-audit B1 / S4 / S5; final SF1) ──
  const movedIds = new Set(updates.map((u) => u.id));
  // Live rows only (NIT2): a voided row under the ID does not "use" its payee.
  const leftUnderKey = await tx.offPortalPayment.count({ where: { clientId: a.clientId, outletCodeKey: toKey, voidedAt: null, id: { notIn: [...movedIds] } } });
  const yPayee = await tx.offPortalPayee.findUnique({ where: { clientId_outletCodeKey: { clientId: a.clientId, outletCodeKey: toKey } }, select: { ...PAYEE_SELECT, createdAt: true } });
  const noidPayee = await tx.offPortalPayee.findUnique({ where: { clientId_outletCodeKey: { clientId: a.clientId, outletCodeKey: ref.key } }, select: { id: true } });
  let payee: UndoResult['payee'] = 'NONE';
  let payeeOverwritten: PayeeSnapshot | null = null;
  const same = (x: Record<string, unknown>, y: Record<string, unknown>, fields: readonly string[]) =>
    fields.every((f) => String(x[f] ?? '').trim().toLowerCase() === String(y[f] ?? '').trim().toLowerCase());
  const DETAIL_FIELDS = ['name', 'phone', 'panNumber', 'bankAccountNumber', 'ifsc', 'upiId'] as const;
  const createNoid = async (from: PayeeSnapshot) => {
    await tx.offPortalPayee.createMany({ data: [{ clientId: a.clientId, ...from, outletCode: ref.code, outletCodeKey: ref.key }], skipDuplicates: true });
  };

  // What OUR payee under the ID looked like when we put it there, if we did (final SF1 — never trust the live payee):
  //  (a) MOVED: the carry-over moved the NOID payee there — its snapshot is `before.payee`;
  //  (b) there was NO payee under the ID before, later rows exist, and the live payee equals EVERY field the recorder
  //      writes for this outlet (name = outlet name or the ID, phone = the outlet mobile, UPI = the outlet's UPI, no
  //      PAN / bank) and was created after the carry-over.
  let ourSnapshot: PayeeSnapshot | null = null;
  if (after.payee === 'MOVED' && before.payee) ourSnapshot = before.payee;
  else if (yPayee && before.payeeUnderIdBefore === null && later.length) {
    const outlet = await tx.scratchOutlet.findFirst({ where: { clientId: a.clientId, id: a.outletId }, select: { name: true, upiId: true, boundMobile: true } });
    const createdAfter = !a.carryOver.createdAt || yPayee.createdAt.getTime() >= new Date(a.carryOver.createdAt).getTime();
    const recorderWrote =
      !!outlet &&
      !!outlet.upiId &&
      createdAfter &&
      [outlet.name, idLabel].some((n) => same({ name: n }, yPayee, ['name'])) &&
      same({ phone: outlet.boundMobile, upiId: outlet.upiId, panNumber: null, bankAccountNumber: null, ifsc: null }, yPayee, ['phone', 'upiId', 'panNumber', 'bankAccountNumber', 'ifsc']);
    if (recorderWrote) ourSnapshot = (({ id: _i, createdAt: _c, ...rest }) => rest)(yPayee);
  }

  if (!noidPayee && (after.payee === 'DROPPED_ON_PORTAL' || after.payee === 'KEPT_EXISTING' || after.payee === 'DROPPED_AMBIGUOUS') && before.payee) {
    await createNoid(before.payee);
    payee = 'RESTORED';
  }
  if (after.payee === 'KEPT_EXISTING' && after.payeeFilled && yPayee) {
    // Empty again the fields the carry-over filled into the real shop's payee — only those still holding our value.
    const back: Record<string, null> = {};
    for (const [f, v] of Object.entries(after.payeeFilled)) if ((yPayee as Record<string, unknown>)[f] === v) back[f] = null;
    if (Object.keys(back).length) await tx.offPortalPayee.update({ where: { id: yPayee.id }, data: back });
  }
  if (ourSnapshot && payee !== 'RESTORED') {
    const unchanged = !!yPayee && same(ourSnapshot as unknown as Record<string, unknown>, yPayee as unknown as Record<string, unknown>, DETAIL_FIELDS);
    if (yPayee) payeeOverwritten = (({ id: _i, createdAt: _c, ...rest }) => rest)(yPayee);
    if (!noidPayee) {
      if (unchanged && leftUnderKey === 0) {
        // Still exactly ours and nothing else uses the ID: move it back.
        await tx.offPortalPayee.update({ where: { id: yPayee!.id }, data: { outletCode: ref.code, outletCodeKey: ref.key } });
        payee = 'MOVED_BACK';
      } else {
        // Re-create the new outlet's payee from what WE put there — never from the live one.
        await createNoid(ourSnapshot);
        payee = 'COPIED_BACK';
      }
    }
    if (yPayee && !unchanged) {
      const changed = DETAIL_FIELDS.filter((f) => !same(ourSnapshot as unknown as Record<string, unknown>, yPayee as unknown as Record<string, unknown>, [f]));
      notes.push(
        `The payee under Outlet ID ${idLabel} changed since the move (${changed.join(', ')}) — it was left alone; the new outlet's payee was re-created from what was moved. Check both before the next payout.`,
      );
    } else if (yPayee && leftUnderKey > 0) {
      notes.push(`The payee under Outlet ID ${idLabel} still holds the new outlet's details (UPI / bank) — ${leftUnderKey} other row(s) are recorded under that ID. Check it before the next payout.`);
    }
  } else if (yPayee && !ourSnapshot && (later.length || after.payee === 'MOVED')) {
    payee = payee === 'RESTORED' ? payee : 'LEFT_ALONE';
    notes.push(`The payee under Outlet ID ${idLabel} is not provably this outlet's — it was left alone. Check whether this outlet needs its own payee details.`);
  }

  const all = [...restore.map((r) => liveById.get(r.id)!), ...later];
  const worked = all.filter((r) => r.tdsMethodology != null);
  const result: UndoResult = {
    restoredRows: restore.length,
    notRestored: snap.filter((r) => !liveById.has(r.id)).map((r) => r.id),
    laterRows: later.length,
    payee,
    rowsLeftUnderId: leftUnderKey,
    fys: fyEffects(all, currentFy.fyLabel),
    alreadyWorkedOut: { rows: worked.length, amountPaise: worked.reduce((s, r) => s + r.amountPaise, 0n).toString() },
    handFixedOverwritten,
    notes,
    closedYearRowsKeptPan,
  };
  if (worked.length) notes.push(`${worked.length} row(s) (₹${(Number(result.alreadyWorkedOut.amountPaise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}) already had TDS worked out — they now count under the new outlet's reference again; the TDS already worked out is not redone.`);
  await tx.auditLog.create({
    data: {
      actorId: a.actorId,
      action: 'UPDATE',
      entityType: CARRY_OVER_UNDO_AUDIT,
      entityId: a.outletId,
      // Every value this undo overwrites.
      oldValues: { outletCodeKey: toKey, rows: all.map(snapOf), payeeUnderId: payeeOverwritten } as unknown as Prisma.InputJsonValue,
      newValues: { outletCode: ref.code, ...result, amountsChanged: false } as unknown as Prisma.InputJsonValue,
      metadata: { clientId: a.clientId, campaignId: a.campaignId, carryOverAuditId: a.carryOver.id, reason: a.reason, actorRole: a.actorRole ?? null, assumed: a.assumed === true } as Prisma.InputJsonValue,
    },
  });
  return result;
}
