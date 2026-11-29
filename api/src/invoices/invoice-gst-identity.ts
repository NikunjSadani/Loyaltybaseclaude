import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { resolveGroupGstin, validGstinOrNull, type GroupGstin } from '../common/group-gstin';
import { isGovRegistrationEnabled } from '../common/gov-registration';

/**
 * The GST identity an invoice is issued on (KYC-GOV-REGISTRATION-DESIGN.md §9.2 — Lane D, MONEY PATH, dual audit;
 * owner decisions D1 / D1b / D2 / D3 + audit fixes A–E, 2026-11-28).
 *
 * A non-GST child outlet of a parent–child group whose group HAS a GSTIN is invoiced on the GROUP GSTIN (the parent's,
 * else the sibling whose GSTIN was approved first — `resolveGroupGstin`), only when the child's PAN equals the PAN
 * inside that GSTIN, and with the GROUP's registration type (D2: set by the first outlet approved holding that GSTIN).
 * GST (and intra/inter-state) then follows that GSTIN via the unchanged `computeGST`; the place of supply is the
 * GSTIN's registered state (D3).
 *
 * Rules, in order:
 *   1. tenant flag `kycGovRegistrationDoc` OFF → the partner's own values, OWN (byte-identical to before);
 *   2. own GSTIN (non-blank)                 → own values, OWN;
 *   3. outlet has no parent                  → own values, NONE;
 *   4. registration type ∉ {REGULAR, COMPOSITE, UNREGISTERED} → own values, NONE;
 *   5. group has no valid GSTIN              → own values, NONE; FLAG only for REGULAR (a real GST loss);
 *   6. group GSTIN's PAN ≠ the child's PAN   → own values, NONE + warn; FLAG only for REGULAR;
 *   7. child UNREGISTERED (PAN matches)      → own values, NONE + FLAG (audit B: "review its GST Registration Type");
 *   8. group registration type not set (D2)  → own values, NONE + FLAG ("approve an outlet holding <GSTIN>");
 *   9. → the group GSTIN with the GROUP's type (Composition → never GST, never flagged), GROUP + source + place of supply.
 *
 * `flagReason` is set only for a REAL loss (owner rule "no silent pass-through", §14-3): the caller issues that invoice
 * WITHOUT GST and lists the outlet loudly (result + audit row). A Composition outlet without GST is normal — not flagged.
 */

export type InvoiceGstinSource = 'OWN' | 'GROUP' | 'NONE';

export interface InvoiceGstIdentity {
  gstNumber: string | null;
  gstRegistrationType: string | null;
  gstinSource: InvoiceGstinSource;
  gstinSourcePartnerId: string | null;
  /** Plain-words reason the outlet could not be invoiced on its group's GSTIN (a real GST loss). */
  flagReason: string | null;
  /** D3 — GROUP only: the GSTIN's registered state (state code + name) = place of supply / billing state. */
  placeOfSupply?: { stateCode: string; state: string | null } | null;
}

export interface InvoiceGstPartner {
  gstNumber: string | null;
  gstRegistrationType: string | null;
  panNumber: string | null;
}

type GroupDb = Parameters<typeof resolveGroupGstin>[0];
type FlagDb = Pick<Prisma.TransactionClient, 'client'>;
type FreezeDb = Pick<Prisma.TransactionClient, 'autoInvoice'>;
export type InvoiceGstDb = GroupDb & FlagDb & FreezeDb;

/** Memo of `resolveGroupGstin` for ONE run, keyed `${clientId}|${parentId}` (tenant-scoped key). */
export type GroupGstinCache = Map<string, GroupGstin | null>;

const GROUP_INVOICED_TYPES = new Set(['REGULAR', 'COMPOSITE']);
const GROUP_CONSIDERED_TYPES = new Set(['REGULAR', 'COMPOSITE', 'UNREGISTERED']);
const logger = new Logger('InvoiceGstIdentity');

/** GST state codes (first two GSTIN digits) → state / UT name (D3 place of supply). */
export const GST_STATE_NAMES: Readonly<Record<string, string>> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra',
  '28': 'Andhra Pradesh', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
  '97': 'Other Territory', '99': 'Centre Jurisdiction',
};

export function placeOfSupplyFor(gstin: string): { stateCode: string; state: string | null } {
  const stateCode = gstin.slice(0, 2);
  return { stateCode, state: GST_STATE_NAMES[stateCode] ?? null };
}

function hasOwnGstin(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.trim() !== '';
}

function normPan(v: string | null | undefined): string {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

function lastFour(v: string): string {
  return v ? `…${v.slice(-4)}` : '(none)';
}

/** "19…1Z5"-style mask for a GSTIN in a flag reason (state code + last 4). */
export function maskGstin(g: string): string {
  return g.length > 6 ? `${g.slice(0, 2)}…${g.slice(-4)}` : '****';
}

/** Does this outlet need the tenant flag + a group lookup at all? (Rules 2–4 never read either.) */
export function needsGroupGstin(partner: InvoiceGstPartner, outletParentId: string | null | undefined): boolean {
  return (
    !hasOwnGstin(partner.gstNumber) &&
    !!outletParentId &&
    GROUP_CONSIDERED_TYPES.has(partner.gstRegistrationType ?? '')
  );
}

export async function resolveInvoiceGstIdentity(
  db: GroupDb,
  args: {
    clientId: string;
    featureOn: boolean;
    partner: InvoiceGstPartner;
    outletParentId: string | null;
  },
  cache: GroupGstinCache,
): Promise<InvoiceGstIdentity> {
  const { clientId, featureOn, partner, outletParentId } = args;
  const own = (gstinSource: InvoiceGstinSource, flagReason: string | null = null): InvoiceGstIdentity => ({
    gstNumber: partner.gstNumber,
    gstRegistrationType: partner.gstRegistrationType,
    gstinSource,
    gstinSourcePartnerId: null,
    flagReason,
  });

  if (!featureOn) return own('OWN'); // 1
  if (hasOwnGstin(partner.gstNumber)) return own('OWN'); // 2
  if (!outletParentId) return own('NONE'); // 3
  const type = partner.gstRegistrationType ?? '';
  if (!GROUP_CONSIDERED_TYPES.has(type)) return own('NONE'); // 4
  const isRegular = type === 'REGULAR';

  const key = `${clientId}|${outletParentId}`;
  let g: GroupGstin | null;
  if (cache.has(key)) {
    g = cache.get(key) ?? null;
  } else {
    g = await resolveGroupGstin(db, clientId, outletParentId);
    cache.set(key, g);
  }
  if (!g) {
    // 5 — only a REGULAR outlet loses GST here (Composition / Unregistered never had any).
    return own(
      'NONE',
      isRegular
        ? 'the outlet has no GSTIN of its own and its parent–child group has no valid GSTIN to invoice on — ' +
            "add the group's GSTIN, or set this outlet's GST Registration Type to Unregistered"
        : null,
    );
  }
  const childPan = normPan(partner.panNumber);
  if (g.pan !== childPan) {
    // 6
    logger.warn(
      `[invoice-gst] ${clientId}: group GSTIN PAN ${lastFour(g.pan)} ≠ child PAN ${lastFour(childPan)} (parent ${outletParentId}) — invoiced without the group GSTIN`,
    );
    return own(
      'NONE',
      isRegular
        ? `the outlet has no GSTIN of its own and its PAN (${lastFour(childPan)}) does not match the PAN inside its group's GSTIN ` +
            `(${lastFour(g.pan)}) — correct the PAN, or give the outlet its own GSTIN`
        : null,
    );
  }
  if (type === 'UNREGISTERED') {
    // 7 — audit B: the silent case.
    return own('NONE', `Outlet set to Unregistered but its group has GSTIN ${maskGstin(g.gstin)} — review its GST Registration Type`);
  }
  if (!g.registrationType) {
    // 8 — D2
    // Parent-sourced GSTIN (owner decision 2026-11-28): Gifsy sets the type on the parent — say exactly that.
    return own(
      'NONE',
      g.sourceIsParent
        ? `Parent ${g.sourcePartnerCode ?? '(unknown code)'}'s GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent`
        : `Group GSTIN's registration type not set yet — approve an outlet holding ${maskGstin(g.gstin)}`,
    );
  }
  // 9 — the GROUP's type (A): Composition → computeGST charges none, and that is normal (no flag).
  return {
    gstNumber: g.gstin,
    gstRegistrationType: g.registrationType,
    gstinSource: 'GROUP',
    gstinSourcePartnerId: g.sourcePartnerId,
    flagReason: null,
    placeOfSupply: placeOfSupplyFor(g.gstin),
  };
}

/**
 * The USABLE identity frozen on the EARLIEST invoice of this outlet + month (D1b, money audit round 2): ONLY a
 * successful GROUP identity (`retailerGstinSource: 'GROUP'`, a valid GSTIN, NO `retailerGstinFlag`). A flagged / NONE /
 * OWN first invoice is never frozen — a later fix (PAN corrected, group GSTIN added, type set, own GSTIN) takes effect.
 */
export function frozenGroupIdentity(
  snapshot: unknown,
): { gstin: string; pan: string; registrationType: string | null; sourcePartnerId: string | null; placeOfSupply: { stateCode: string; state: string | null } } | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const s = snapshot as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
  if (s.retailerGstinSource !== 'GROUP' || str(s.retailerGstinFlag)) return null;
  const gstin = validGstinOrNull(str(s.retailerGstin));
  if (!gstin) return null;
  return {
    gstin,
    pan: gstin.slice(2, 12),
    registrationType: str(s.gstRegistrationType),
    sourcePartnerId: str(s.retailerGstinSourcePartnerId),
    placeOfSupply: { stateCode: str(s.placeOfSupplyStateCode) ?? gstin.slice(0, 2), state: str(s.placeOfSupply) ?? GST_STATE_NAMES[gstin.slice(0, 2)] ?? null },
  };
}

/**
 * One generation run's resolver: reads each tenant's flag AT MOST ONCE (from `client.features`, only for a GROUPED
 * outlet — an ungrouped run issues no extra query) and memoizes `resolveGroupGstin` per (tenant, parentId).
 *
 * D1b FREEZE PER MONTH (flag ON, grouped outlets WITHOUT their own GSTIN): pass `freeze = { outletCode, period }`; when
 * that outlet + month has a NON-VOID invoice (any kind) issued on a usable GROUP identity (see `frozenGroupIdentity`),
 * the EARLIEST such one's GSTIN / type / source is reused (round 4: flagged / NONE / OWN invoices before it are skipped;
 * a voided invoice never pins its GSTIN) — one outlet + month never carries two group GSTINs — after re-checking the PAN being
 * invoiced (for a TDS invoice: the payee PAN snapshot) against the frozen GSTIN's PAN (mismatch → no GSTIN + flag).
 * `prefetchFreeze` loads every outlet's earliest invoice for a period in ONE query (audit round 2, item 7); without it
 * each lookup is one findFirst. Use one resolver per run / transaction; never share across runs.
 */
type FrozenGroup = NonNullable<ReturnType<typeof frozenGroupIdentity>>;

/** Rows ordered [createdAt asc, id asc] → outletCode → its FIRST usable GROUP identity (others skipped). */
function firstUsablePerOutlet(rows: Array<{ outletCode: string; snapshot: unknown }> | null | undefined): Map<string, FrozenGroup> {
  const m = new Map<string, FrozenGroup>();
  for (const r of rows ?? []) {
    if (m.has(r.outletCode)) continue;
    const fz = frozenGroupIdentity(r.snapshot);
    if (fz) m.set(r.outletCode, fz);
  }
  return m;
}

export function createInvoiceGstResolver(db: InvoiceGstDb) {
  const flags = new Map<string, Promise<boolean>>();
  const cache: GroupGstinCache = new Map();
  /** `${clientId}|${period}` → outletCode → the month's frozen group identity (only outlets that have one). */
  const prefetched = new Map<string, Map<string, FrozenGroup>>();
  const flagOf = (clientId: string): Promise<boolean> => {
    let p = flags.get(clientId);
    if (!p) {
      p = db.client
        .findUnique({ where: { id: clientId }, select: { features: true } })
        .then((c) => isGovRegistrationEnabled(c?.features));
      flags.set(clientId, p);
    }
    return p;
  };
  /**
   * Round 4: the month's frozen identity = the EARLIEST USABLE GROUP snapshot (`frozenGroupIdentity`) among the
   * outlet + period's NON-VOID invoices (any kind). A flagged / NONE / OWN invoice before it does not stop the freeze;
   * a voided invoice never pins its GSTIN. Prefetched (one query per run) when available; else one query per outlet.
   */
  const frozenFor = async (clientId: string, outletCode: string, period: string): Promise<FrozenGroup | null> => {
    const pre = prefetched.get(`${clientId}|${period}`);
    if (pre) return pre.get(outletCode) ?? null;
    const rows = await db.autoInvoice.findMany({
      where: { clientId, outletCode, period, voidedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { outletCode: true, snapshot: true },
    });
    return firstUsablePerOutlet(rows).get(outletCode) ?? null;
  };

  const resolve = async (
    clientId: string,
    partner: InvoiceGstPartner,
    outletParentId: string | null | undefined,
    freeze?: { outletCode: string; period: string } | null,
  ): Promise<InvoiceGstIdentity> => {
    const parentId = outletParentId ?? null;
    // Owner rule "own GSTIN wins" (KYC audit round 3, money #1): an outlet with its OWN GSTIN (live — incl. a re-KYC
    // approved mid-month) is resolved OWN before any freeze; the month freeze only ever applies to outlets WITHOUT one.
    const wantsFreeze = !!parentId && !!freeze?.outletCode && !!freeze?.period && !hasOwnGstin(partner.gstNumber);
    // Rules 2–4 need neither the flag nor a lookup (and give the partner's own values either way) — unless the month
    // may already be frozen for a grouped outlet.
    const featureOn = needsGroupGstin(partner, parentId) || wantsFreeze ? await flagOf(clientId) : false;
    if (featureOn && wantsFreeze) {
      const fz = await frozenFor(clientId, freeze!.outletCode, freeze!.period);
      if (fz) {
        const pan = normPan(partner.panNumber);
        if (fz.pan !== pan) {
          logger.warn(
            `[invoice-gst] ${clientId}: ${freeze!.outletCode} ${freeze!.period} frozen GSTIN PAN ${lastFour(fz.pan)} ≠ invoiced PAN ${lastFour(pan)} — invoiced without it`,
          );
          return {
            gstNumber: null,
            gstRegistrationType: partner.gstRegistrationType,
            gstinSource: 'NONE',
            gstinSourcePartnerId: null,
            flagReason:
              `the PAN being invoiced (${lastFour(pan)}) does not match the PAN inside the GSTIN this month's invoices use ` +
              `(${lastFour(fz.pan)}) — correct the PAN, or give the outlet its own GSTIN`,
          };
        }
        return {
          gstNumber: fz.gstin,
          gstRegistrationType: fz.registrationType,
          gstinSource: 'GROUP',
          gstinSourcePartnerId: fz.sourcePartnerId,
          flagReason: null,
          placeOfSupply: fz.placeOfSupply,
        };
      }
    }
    return resolveInvoiceGstIdentity(db, { clientId, featureOn, partner, outletParentId: parentId }, cache);
  };

  /**
   * Audit round 2 item 7: ONE query for every listed outlet's earliest invoice of `period` (pass the GROUPED outlets
   * only). No-op for an empty list or a flag-OFF tenant (no query beyond the memoized flag read).
   */
  const prefetchFreeze = async (clientId: string, period: string, outletCodes: string[]): Promise<void> => {
    const key = `${clientId}|${period}`;
    if (outletCodes.length === 0 || prefetched.has(key)) return;
    if (!(await flagOf(clientId))) return;
    const rows = await db.autoInvoice.findMany({
      where: { clientId, period, outletCode: { in: [...new Set(outletCodes)] }, voidedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { outletCode: true, snapshot: true },
    });
    prefetched.set(key, firstUsablePerOutlet(rows));
  };

  return Object.assign(resolve, { prefetchFreeze });
}

export type InvoiceGstResolver = ReturnType<typeof createInvoiceGstResolver>;

/**
 * The snapshot keys an invoice carries for its GST identity — ONLY when there is something to say (flag-ON only):
 *   GROUP → `retailerGstinSource`, `retailerGstinSourcePartnerId`, `placeOfSupplyStateCode`, `placeOfSupply` (D3);
 *   flagged → `retailerGstinFlag` (the loss is recorded on the invoice itself; such a snapshot is NEVER frozen — D1b
 *   round 2 — so a later fix takes effect for the month).
 * OWN / NONE without a flag → {} (those snapshots are unchanged).
 */
export function gstSourceSnapshotKeys(
  id: Pick<InvoiceGstIdentity, 'gstinSource' | 'gstinSourcePartnerId'> &
    Partial<Pick<InvoiceGstIdentity, 'flagReason' | 'placeOfSupply' | 'gstNumber'>> | null | undefined,
): {
  retailerGstinSource?: 'GROUP';
  retailerGstinSourcePartnerId?: string | null;
  placeOfSupplyStateCode?: string;
  placeOfSupply?: string | null;
  retailerGstinFlag?: string;
} {
  if (!id) return {};
  const pos = id.placeOfSupply ?? (id.gstinSource === 'GROUP' && id.gstNumber ? placeOfSupplyFor(id.gstNumber) : null);
  return {
    ...(id.gstinSource === 'GROUP'
      ? {
          retailerGstinSource: 'GROUP' as const,
          retailerGstinSourcePartnerId: id.gstinSourcePartnerId ?? null,
          ...(pos ? { placeOfSupplyStateCode: pos.stateCode, placeOfSupply: pos.state } : {}),
        }
      : {}),
    ...(id.flagReason ? { retailerGstinFlag: id.flagReason } : {}),
  };
}

/** One flagged outlet in a generation / confirm / paid / download result (owner rule "no silent pass-through"). */
export interface InvoiceGstFlagItem {
  outletCode: string;
  reason: string;
  /** The invoice issued without GST, when known (a fresh invoice). */
  invoiceNumber?: string;
}

/** IST calendar-day start (ms) of `nowMs` — the "same day" for the flag de-duplication. */
export function istDayStartMs(nowMs: number): number {
  const IST = 330 * 60 * 1000;
  return Math.floor((nowMs + IST) / 86_400_000) * 86_400_000 - IST;
}

/** The invoice kind a run source writes: invoice run / confirm → SERVICE; payout paid → TDS. */
export function invoiceKindForSource(source: 'GENERATE' | 'CONFIRM' | 'PAID'): 'SERVICE' | 'TDS' {
  return source === 'PAID' ? 'TDS' : 'SERVICE';
}

/**
 * Audit C (+ round 2 item 3): persist a run's flags durably — one AuditLog row per run, written in the run's own
 * transaction — so they are not lost when the screen closes, WITHOUT inflating the trail: a flag already recorded TODAY
 * (IST) for the same tenant + outlet + period + invoice kind + reason (a regeneration, a second linked confirm) is not
 * written again; duplicates inside one run collapse too. Each flag carries `period` + `invoiceKind`. No-op (no query)
 * for an empty list (flag-OFF / clean runs write nothing).
 */
export async function recordInvoiceGstFlags(
  db: Pick<Prisma.TransactionClient, 'auditLog'>,
  a: {
    clientId: string;
    source: 'GENERATE' | 'CONFIRM' | 'PAID';
    entityId: string;
    period: string;
    actorId?: string | null;
    flags: InvoiceGstFlagItem[];
    nowMs?: number;
  },
): Promise<void> {
  if (a.flags.length === 0) return;
  const invoiceKind = invoiceKindForSource(a.source);
  const keyOf = (f: { outletCode?: unknown; reason?: unknown }, period: unknown, kind: unknown) =>
    `${String(f.outletCode)}|${String(period)}|${String(kind)}|${String(f.reason)}`;
  const today = await db.auditLog.findMany({
    where: {
      entityType: 'INVOICE_GST_FLAGS',
      createdAt: { gte: new Date(istDayStartMs(a.nowMs ?? Date.now())) },
      metadata: { path: ['clientId'], equals: a.clientId },
    },
    select: { metadata: true },
  });
  const seen = new Set<string>();
  for (const r of today ?? []) {
    const m = (r.metadata ?? {}) as { clientId?: unknown; period?: unknown; flags?: Array<{ outletCode?: unknown; reason?: unknown; period?: unknown; invoiceKind?: unknown }> };
    if (m.clientId !== a.clientId) continue;
    for (const f of m.flags ?? []) seen.add(keyOf(f, f.period ?? m.period, f.invoiceKind));
  }
  const fresh: Array<InvoiceGstFlagItem & { period: string; invoiceKind: 'SERVICE' | 'TDS' }> = [];
  for (const f of a.flags) {
    const k = keyOf(f, a.period, invoiceKind);
    if (seen.has(k)) continue;
    seen.add(k);
    fresh.push({ ...f, period: a.period, invoiceKind });
  }
  if (fresh.length === 0) return;
  await db.auditLog.create({
    data: {
      action: 'EXPORT',
      entityType: 'INVOICE_GST_FLAGS',
      entityId: a.entityId,
      actorId: a.actorId ?? null,
      metadata: { clientId: a.clientId, source: a.source, period: a.period, flags: fresh } as unknown as Prisma.InputJsonValue,
    },
  });
}