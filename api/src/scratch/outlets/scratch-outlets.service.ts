/**
 * Scratch cards — outlet list (WP-W2; SCRATCH-CARD-MODULE-DESIGN.md §2.3 ScratchOutlet/ScratchOutletUpload, §4.1, §5.1).
 * TENANT-SCOPED: every query filters by the caller's clientId (the JWT tenant — an assumed Gifsy admin is pinned to the
 * assumed tenant); the module answers 404 unless the tenant's `features.scratchCards` flag is on (ScratchFeatureGuard on
 * the controllers).
 *
 * Setup (GIFSY_ADMIN assumed into the client — D8/OQ-4 — or the brand's own CLIENT_ADMIN, owner 2026-12-07): template → upload PREVIEW (every row classified: new / update /
 * unchanged / conflict / rejected-with-reason; KYC auto-link matches; warnings) → CONFIRM by previewId + the SAME file
 * (SHA-256 checked) in ONE transaction under a campaign-level advisory lock, re-analysed inside it. A newer preview of
 * the same campaign discards the older one (stale-tab guard — VoucherDispersal previewId pattern); confirming an
 * already-confirmed preview returns the stored result (idempotent).
 *
 * Lookup (SALES, used by the redeem form — §4.1): by outlet ID ignoring case (D5), within the caller's tenant +
 * campaign only; mobiles are masked (M4).
 *
 * Owner rule "no silent pass-through": every rejected / conflict row is in the preview, the confirm result and the
 * stored upload row (`rejectedRows`) with its reason. PII never logged.
 *
 * "Outlet beats + ISR mapping" (per-client switch, owner 2026-12-07, Pladis — outlet-mapping.ts; OFF ⇒ every path here
 * is exactly as before): template / parse / classify gain Beat ID, Beat Name, ISR ID, New outlet ref; the outlet list
 * shows them; the lookup refuses (no mobile) an outlet the rep may not redeem; `search` feeds the redeem dropdown with
 * ONLY the outlets the rep may redeem (mapped to them / their downline, plus unmapped ones).
 */
import { measureOf } from '../measure';
import { LIVE_REDEMPTION } from '../redemptions-admin/redemption-admin.rules';
import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { hidesTierFor, TIER_HIDDEN_ROLE } from '../tier-visibility';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { REPORTS_CLIENT_ID } from '../../common/report-recipients';
import { SCRATCH_ASSUME_FIRST_MESSAGE } from '../scratch-feature.guard';
import { SCRATCH_STAFF_ROLES, scratchFreeOutletNameOn, staffPhoneVariants } from '../redeem/redeem.rules';
import { loadSalesHierarchy } from '../../sales/sales-hierarchy.loader';
import { descendantSalesUserIds } from '../../sales/sales-hierarchy-access.helper';
import {
  CARRY_OVER_AUDIT,
  CARRY_OVER_UNDO_AUDIT,
  carryOverManyNoIdTds,
  carryOverNoIdTds,
  noIdTdsTotals,
  undoCarryOverTds,
  type NoIdCarryOverResult,
} from '../tds/scratch-tds-carry-over';
import { newBlankIdOutletKey, outletKeysFor, possibleDuplicates } from './outlet-mapping';
import { fillOutletKeys } from './outlet-keys';
import { NO_ID_TWIN_UPLOAD_WARNING, scratchOneRedemptionPerOutletOn } from '../redeem/one-redemption-per-outlet';
import { coversWholeTenant, isBlankIdOutlet, mayRedeemOutlet, OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE, outletMappingEnabled, outletMappingEnabledFrom, outletNameKey, outletTextKey, EXACT_NAME_KEY_PREFIX } from './outlet-mapping';
import {
  buildScratchOutletTemplate,
  checkOutletIdFormat,
  compileOutletIdFormat,
  maskMobile,
  OUTLET_ID_MAX_CHARS,
  outletCodeKeyOf,
  parseScratchOutletFile,
  type OutletIdFormat,
  type ParsedScratchOutletRow,
  type RejectedScratchOutletRow,
} from './scratch-outlets.parse';
import {
  classifyScratchOutletRows,
  type ClassifiedScratchOutletRow,
  type ClassifiedScratchOutletUpload,
  type ExistingScratchOutlet,
  type IsrResolution,
  isrCodeKeyOf,
  type PortalOutletMatch,
} from './scratch-outlets.classify';

export const SCRATCH_SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'] as const;
/** Outlet-list setup (template / preview / confirm / uploads / list): an assumed Gifsy admin or the brand's CLIENT_ADMIN. */
export const SCRATCH_OUTLET_SETUP_ROLES = ['GIFSY_ADMIN', 'CLIENT_ADMIN'] as const;

/** Outlet search (redeem dropdown): default / max matches per request. */
export const SCRATCH_OUTLET_SEARCH_DEFAULT_LIMIT = 20;
export const SCRATCH_OUTLET_SEARCH_MAX_LIMIT = 20;
/** Search text is cut to this many characters (longer than any outlet ID or name is useless). */
const SEARCH_Q_MAX = 60;

/** Rows of the new / update / unchanged lists sent back in a preview (rejected / conflict / warning rows: ALL). */
const PREVIEW_ROW_CAP = 500;
const CHUNK = 1000;
/** Mobiles per staff-phone lookup (each expands to 5 stored forms in an indexed `phone IN (…)`). */
const STAFF_CHUNK = 200;

/**
 * Preview / confirm warning (owner 2026-12-07): the list mobile is the phone of an ACTIVE staff login of this brand —
 * the same test the redeem form applies (SCRATCH_STAFF_ROLES + staffPhoneVariants), which would REFUSE the redemption.
 */
export const staffListMobileWarning = (masked: string | null) =>
  `Mobile ${masked ?? ''} is the phone of an active staff member of this brand — a redemption to it will be refused. Use the outlet owner's own mobile.`;

/** Who uploaded, in plain words for the upload history (owner 2026-12-07). */
export function uploaderLabel(role: string | null | undefined): string {
  if (role === 'CLIENT_ADMIN') return 'Head office';
  if (role === 'GIFSY_ADMIN' || role === 'GIFSY_STAFF') return 'Gifsy';
  return role ?? 'Unknown';
}

type Db = Prisma.TransactionClient | PrismaService;

const EXISTING_SELECT = {
  id: true,
  outletCode: true,
  outletCodeKey: true,
  name: true,
  nameSource: true,
  inList: true,
  uploadMobile: true,
  uploadZone: true,
  uploadExtra: true,
  matchedOutletId: true,
  matchedPartnerId: true,
  boundMobile: true,
  upiId: true,
  clubId: true,
  beatId: true,
  beatName: true,
  mappedSalesUserId: true,
  tdsSameAsOutletId: true,
} as const;

/** One sales user as an "ISR ID" candidate. */
interface IsrCandidate {
  id: string;
  employeeCode: string;
  isActive: boolean;
  deletedAt: Date | null;
  user: { name: string | null; role: string; status: string; deletedAt: Date | null } | null;
}

const isrLabel = (c: { employeeCode: string; user: { name: string | null } | null }) => (c.user?.name ? `${c.employeeCode} · ${c.user.name}` : c.employeeCode);

/**
 * PURE: an "ISR ID" of the file against the tenant's sales users whose code matches it ignoring case. Only a LIVE ISR
 * maps (role SALES_ISR, not removed, active profile + login); anything else is the row's rejection reason.
 */
export function resolveIsrCode(code: string, candidates: IsrCandidate[]): IsrResolution {
  const live = (c: IsrCandidate) => c.deletedAt == null && c.user != null && c.user.deletedAt == null;
  const exact = candidates.filter((c) => c.employeeCode.trim() === code.trim());
  const pool = exact.length ? exact : candidates;
  if (!pool.length) return { error: `ISR ID "${code}" is not a sales user of this brand. Not applied — fix the ISR ID, or leave it blank.` };
  const alive = pool.filter(live);
  if (!alive.length) return { error: `ISR ID "${code}" was removed from the sales team. Not applied — map the outlet to a current ISR, or leave it blank.` };
  if (alive.length > 1) {
    return { error: `ISR ID "${code}" matches ${alive.length} sales users that differ only in upper / lower case (${alive.map((c) => c.employeeCode).join(', ')}). Not applied — fix the employee codes first.` };
  }
  const c = alive[0];
  if (c.user!.role !== 'SALES_ISR') {
    return { error: `ISR ID "${code}" (${isrLabel(c)}) is not an ISR — only an ISR (the lowest-level rep) can be mapped to an outlet. Not applied.` };
  }
  if (!c.isActive || c.user!.status !== 'ACTIVE') {
    return { error: `ISR ID "${code}" (${isrLabel(c)}) is not active. Not applied — map the outlet to an active ISR, or leave it blank.` };
  }
  return { salesUserId: c.id, label: isrLabel(c) };
}

/** A stored "not applied" row (rejectedRows JSON): parse rejects + conflicts, each with its reasons. */
export interface StoredRejectedRow {
  rowNumber: number;
  outletCode: string;
  kind: 'REJECTED' | 'CONFLICT';
  reasons: string[];
}

function chunks<T>(xs: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

interface CampaignRow {
  id: string;
  clientId: string;
  code: string;
  name: string;
  outletIdPattern: string | null;
  outletIdMinLen: number | null;
  outletIdMaxLen: number | null;
  /** Read only for settings.outletIdSamples (the format hint's examples, F-c). */
  settings?: unknown;
}

@Injectable()
export class ScratchOutletsService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Access ──────────────────────────────────────────────────────────────────────────────────

  // The tenant flag (`features.scratchCards`, 404 + SCRATCH_MODULE_OFF_MESSAGE when off; un-assumed Gifsy ⇒ 400) is the
  // shared ScratchFeatureGuard on both controllers — read uncached, so switching the module off is immediate. The
  // checks below are the role / assumed-tenant defence in depth (the service is also callable from other modules).

  /**
   * Setup: a GIFSY_ADMIN assumed into the client (D8, OQ-4), or the brand's own CLIENT_ADMIN (owner 2026-12-07 — head
   * office maintains its outlet list). Returns the caller's JWT clientId — the ONLY tenant this request can touch: a
   * client admin is pinned to its own tenant exactly as an assumed Gifsy admin is pinned to the assumed one (no tenant
   * input anywhere; every query below filters by this id). MIS_USER / SALES / GIFSY_STAFF are refused.
   */
  private setupClient(user: JwtPayload): string {
    if (user.role === 'CLIENT_ADMIN') {
      if (!user.clientId || user.clientId === REPORTS_CLIENT_ID) throw new ForbiddenException('Forbidden');
      return user.clientId;
    }
    if (user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException("Only a Gifsy admin or the brand's head office can manage scratch-card outlet lists.");
    }
    if (!user.assumed || !user.clientId || user.clientId === REPORTS_CLIENT_ID) {
      throw new BadRequestException(SCRATCH_ASSUME_FIRST_MESSAGE);
    }
    return user.clientId;
  }

  /** Redeem-form lookup: SALES roles of the tenant (§5.2). */
  private salesClient(user: JwtPayload): string {
    if (!(SCRATCH_SALES_ROLES as readonly string[]).includes(user.role)) throw new ForbiddenException('Forbidden');
    if (!user.clientId) throw new ForbiddenException('Forbidden');
    return user.clientId;
  }

  private async campaign(db: Db, clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await db.scratchCampaign.findFirst({
      where: { id: campaignId, clientId },
      select: { id: true, clientId: true, code: true, name: true, outletIdPattern: true, outletIdMinLen: true, outletIdMaxLen: true, settings: true },
    });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  /** The client's "Outlet beats + ISR mapping" switch (uncached; fails closed). */
  private mappingOn(clientId: string): Promise<boolean> {
    return outletMappingEnabled(this.prisma, clientId);
  }

  /**
   * The upload's switches from ONE uncached features read: "Outlet beats + ISR mapping" and "Outlet name is free text"
   * (owner 2026-12-16, Pladis — redeem.rules.ts). Fails closed: on a DB error both read as OFF (the strict name rule).
   */
  private async uploadSwitchesOf(clientId: string): Promise<{ mapping: boolean; freeName: boolean }> {
    try {
      const features = (await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } }))?.features;
      return { mapping: outletMappingEnabledFrom(features), freeName: scratchFreeOutletNameOn(features) };
    } catch {
      return { mapping: false, freeName: false };
    }
  }

  /**
   * The caller's sales profile + downline (self included; REMOVED reps below included so an outlet mapped to a removed
   * ISR stays with the managers above them — outlet-mapping.ts). Tenant-scoped edge list.
   */
  async callerDownline(db: Db, clientId: string, userId: string, role = ''): Promise<{ salesUserId: string; downline: Set<string>; wholeTenant: boolean }> {
    const su = await db.salesUser.findFirst({ where: { userId, clientId, deletedAt: null }, select: { id: true, isActive: true } });
    if (!su || su.isActive === false) throw new ForbiddenException('Your sales profile is not active for this brand.');
    const edges = await loadSalesHierarchy(db, clientId);
    const downline = descendantSalesUserIds(su.id, edges, { includeDeleted: true });
    return { salesUserId: su.id, downline, wholeTenant: coversWholeTenant(role, downline, edges) };
  }

  private format(c: CampaignRow): OutletIdFormat {
    try {
      return compileOutletIdFormat(c);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  // ── Template ────────────────────────────────────────────────────────────────────────────────

  async template(user: JwtPayload, campaignId: string): Promise<{ buffer: Buffer; filename: string }> {
    const clientId = await this.setupClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const { mapping, freeName } = await this.uploadSwitchesOf(clientId);
    return { buffer: buildScratchOutletTemplate(c, { mapping, freeName }), filename: `scratch-outlets-${c.code}-template.xlsx` };
  }

  // ── Analysis (preview + confirm; confirm re-runs it inside its transaction) ─────────────────

  private async analyse(db: Db, clientId: string, campaignId: string, rows: ParsedScratchOutletRow[], mapping = false): Promise<ClassifiedScratchOutletUpload> {
    const keys = [...new Set(rows.map((r) => r.outletCodeKey))];
    const mobiles = [...new Set(rows.map((r) => r.mobile).filter((m): m is string => !!m))];

    const existingByKey = new Map<string, ExistingScratchOutlet>();
    for (const part of chunks(keys)) {
      const found = await db.scratchOutlet.findMany({ where: { clientId, campaignId, outletCodeKey: { in: part } }, select: EXISTING_SELECT });
      for (const o of found) existingByKey.set(o.outletCodeKey, o as ExistingScratchOutlet);
    }

    // KYC auto-link: portal Outlets of THIS tenant, code matched ignoring case (D5).
    const portalByKey = new Map<string, PortalOutletMatch[]>();
    for (const part of chunks(keys)) {
      const found = await db.outlet.findMany({
        where: { clientId, outletCode: { in: part, mode: 'insensitive' } },
        select: { id: true, outletCode: true, partnerId: true },
      });
      for (const o of found) {
        const k = outletCodeKeyOf(o.outletCode);
        portalByKey.set(k, [...(portalByKey.get(k) ?? []), o]);
      }
    }

    const mobileHolders: ExistingScratchOutlet[] = [];
    for (const part of chunks(mobiles)) {
      const found = await db.scratchOutlet.findMany({
        where: { clientId, campaignId, OR: [{ uploadMobile: { in: part } }, { boundMobile: { in: part } }] },
        select: EXISTING_SELECT,
      });
      mobileHolders.push(...(found as ExistingScratchOutlet[]));
    }
    const extra = mapping ? await this.mappingInputs(db, clientId, campaignId, rows, existingByKey) : {};
    const cls = classifyScratchOutletRows({ rows, existingByKey, portalByKey, mobileHolders, mapping, ...extra });
    await this.warnStaffMobiles(db, clientId, cls);
    if (mapping) await this.warnTdsMoves(db, clientId, cls);
    if (mapping) await this.warnRedeemedNoIdTwins(db, clientId, campaignId, cls);
    return cls;
  }

  /** Mapping switch: the file's "New outlet ref" targets, "ISR ID" resolutions and the current ISRs' labels. */
  private async mappingInputs(db: Db, clientId: string, campaignId: string, rows: ParsedScratchOutletRow[], existingByKey: Map<string, ExistingScratchOutlet>) {
    const refs = [...new Set(rows.map((r) => r.newOutletRef).filter((x): x is string => !!x))];
    const existingByRef = new Map<string, ExistingScratchOutlet>();
    for (const part of chunks(refs)) {
      const found = await db.scratchOutlet.findMany({ where: { clientId, campaignId, id: { in: part } }, select: EXISTING_SELECT });
      for (const o of found) existingByRef.set(o.id, o as ExistingScratchOutlet);
    }
    const codes = [...new Set(rows.map((r) => (r.isr?.kind === 'set' ? r.isr.code.trim() : '')).filter(Boolean))];
    const isrByCode = new Map<string, IsrResolution>();
    for (const part of chunks(codes)) {
      const found = (await db.salesUser.findMany({
        where: { clientId, employeeCode: { in: part, mode: 'insensitive' } },
        select: { id: true, employeeCode: true, isActive: true, deletedAt: true, user: { select: { name: true, role: true, status: true, deletedAt: true } } },
      })) as IsrCandidate[];
      const byKey = new Map<string, IsrCandidate[]>();
      for (const c of found) byKey.set(isrCodeKeyOf(c.employeeCode), [...(byKey.get(isrCodeKeyOf(c.employeeCode)) ?? []), c]);
      for (const code of part) isrByCode.set(isrCodeKeyOf(code), resolveIsrCode(code, byKey.get(isrCodeKeyOf(code)) ?? []));
    }
    const mappedIds = [...new Set([...existingByKey.values(), ...existingByRef.values()].map((o) => o.mappedSalesUserId).filter((x): x is string => !!x))];
    const isrLabelById = await this.isrLabels(db, clientId, mappedIds);
    return { existingByRef, isrByCode, isrLabelById };
  }

  /** SalesUser.id → "code · name" (" (removed)" when removed). Tenant-scoped. */
  private async isrLabels(db: Db, clientId: string, ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const part of chunks(ids)) {
      const found = await db.salesUser.findMany({
        where: { clientId, id: { in: part } },
        select: { id: true, employeeCode: true, deletedAt: true, user: { select: { name: true } } },
      });
      for (const c of found) out.set(c.id, `${isrLabel(c)}${c.deletedAt ? ' (removed)' : ''}`);
    }
    return out;
  }

  /**
   * Mapping switch: a no-ID outlet given its ID by this upload takes its 194R register rows with it (carry-over,
   * owner 2026-12-08) — say so on the row BEFORE confirming: "N 194R rows (₹X) will move to Outlet ID Y".
   */
  private async warnTdsMoves(db: Db, clientId: string, cls: ClassifiedScratchOutletUpload): Promise<void> {
    const giving = cls.updateRows.filter((r) => r.existingId && 'outletCodeKey' in r.data);
    if (!giving.length) return;
    const totals = await noIdTdsTotals(db, clientId, giving.map((r) => r.existingId!));
    for (const r of giving) {
      const t = totals.get(r.existingId!);
      if (!t?.rows) continue;
      r.warnings.push(
        `${t.rows} 194R ${t.rows === 1 ? 'row' : 'rows'} (₹${(Number(t.amountPaise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}) recorded for this new outlet in Off-portal payments will move to Outlet ID ${r.outletCode}. This financial year's rows take the PAN of a portal outlet with that ID; earlier years keep theirs.`,
      );
    }
  }

  /**
   * "One redemption per outlet per campaign" ON (owner 2026-12-15; no-ID outlets exist only with the mapping switch):
   * a row WITHOUT a "New outlet ref" whose name + beat (canonical keys) are exactly those of a rep-added NO-ID outlet
   * that already has cards in this campaign is probably that shop uploaded under its ID — WARN (never block: the owner's
   * upload flow goes on) and say how to link it. Redeem refuses that ID outlet anyway (onceAlreadyGiven's no-ID twin).
   * Switch OFF ⇒ nothing read beyond the one features read. ⚠️ A future redemption delete must be excluded here too.
   */
  private async warnRedeemedNoIdTwins(db: Db, clientId: string, campaignId: string, cls: ClassifiedScratchOutletUpload): Promise<void> {
    const client = await db.client.findUnique({ where: { id: clientId }, select: { features: true } });
    if (!scratchOneRedemptionPerOutletOn(client?.features)) return;
    const rows = [...cls.newRows, ...cls.updateRows, ...cls.unchangedRows]
      .filter((r) => !r.newOutletRef && r.outletCode)
      .map((r) => ({ r, nk: outletNameKey(r.name), bk: outletTextKey(r.beatName) }))
      .filter((x): x is { r: ClassifiedScratchOutletRow; nk: string; bk: string | null } => !!x.nk);
    const nameKeys = [...new Set(rows.map((x) => x.nk))];
    if (!nameKeys.length) return;
    const given = new Set<string>();
    for (const part of chunks(nameKeys)) {
      const twins = await db.scratchOutlet.findMany({
        where: { clientId, campaignId, outletCode: '', nameKey: { in: part }, redemptions: { some: { ...LIVE_REDEMPTION } } },
        select: { nameKey: true, beatKey: true },
      });
      for (const t of twins) given.add(`${t.nameKey}|${t.beatKey ?? ''}`);
    }
    for (const { r, nk, bk } of rows) if (given.has(`${nk}|${bk ?? ''}`)) r.warnings.push(NO_ID_TWIN_UPLOAD_WARNING);
  }

  /**
   * Loud warning on every row that will be (or stays) in the list with a mobile that is an ACTIVE staff phone of this
   * tenant — the redeem form refuses such a mobile later (self-dealing rule), so say so now. Tenant-scoped by clientId.
   */
  private async warnStaffMobiles(db: Db, clientId: string, cls: ClassifiedScratchOutletUpload): Promise<void> {
    const rows = [...cls.newRows, ...cls.updateRows, ...cls.unchangedRows].filter((r) => !!r.mobile);
    const mobiles = [...new Set(rows.map((r) => r.mobile!))];
    if (!mobiles.length) return;
    const staff = new Set<string>();
    for (const part of chunks(mobiles, STAFF_CHUNK)) {
      const users = await db.user.findMany({
        where: {
          clientId,
          status: 'ACTIVE',
          deletedAt: null,
          role: { in: SCRATCH_STAFF_ROLES as unknown as UserRole[] },
          phone: { in: part.flatMap(staffPhoneVariants) },
        },
        select: { phone: true },
      });
      for (const u of users) {
        const d = (u.phone ?? '').replace(/\D/g, '').slice(-10);
        if (d) staff.add(d);
      }
    }
    for (const r of rows) if (staff.has(r.mobile!)) r.warnings.push(staffListMobileWarning(r.mobileMasked));
  }

  /** The preview's / result's list-mobile changes (UPDATE rows only): the next redemption's OTP goes to `to`. */
  private static mobileChanges(rows: ClassifiedScratchOutletRow[]) {
    return rows
      .filter((r) => r.kind === 'UPDATE' && r.mobileChange)
      .map((r) => ({ rowNumber: r.rowNumber, outletCode: r.outletCode, name: r.name, from: r.mobileChange!.from, to: r.mobileChange!.to }));
  }

  private parse(file: Express.Multer.File | undefined, fmt: OutletIdFormat, mapping = false, freeName = false) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose the outlet list (.xlsx) to upload.');
    const parsed = parseScratchOutletFile(file.buffer, fmt, { mapping, freeName });
    if (parsed.fileError) throw new BadRequestException(parsed.fileError);
    return parsed;
  }

  /** A classifier-REJECTED row (shared list mobile) in the same shape as a parse reject. */
  private static asRejected(r: ClassifiedScratchOutletRow): RejectedScratchOutletRow {
    return { rowNumber: r.rowNumber, outletCode: r.outletCode, name: r.name ?? '', reasons: r.reasons };
  }

  /** Parse rejects + classifier rejects (shared list mobile), in row order. */
  private static allRejected(parsed: RejectedScratchOutletRow[], cls: ClassifiedScratchOutletRow[]): RejectedScratchOutletRow[] {
    return [...parsed, ...cls.map(ScratchOutletsService.asRejected)].sort((a, b) => a.rowNumber - b.rowNumber);
  }

  private static stored(rejected: RejectedScratchOutletRow[], conflicts: ClassifiedScratchOutletRow[]): StoredRejectedRow[] {
    return [
      ...rejected.map((r) => ({ rowNumber: r.rowNumber, outletCode: r.outletCode, kind: 'REJECTED' as const, reasons: r.reasons })),
      ...conflicts.map((r) => ({ rowNumber: r.rowNumber, outletCode: r.outletCode, kind: 'CONFLICT' as const, reasons: r.reasons })),
    ].sort((a, b) => a.rowNumber - b.rowNumber);
  }

  private static view(r: ClassifiedScratchOutletRow) {
    return {
      rowNumber: r.rowNumber,
      outletCode: r.outletCode,
      kind: r.kind,
      name: r.name,
      mobileMasked: r.mobileMasked,
      mobile: r.mobile,
      zone: r.zone,
      changes: r.changes,
      kept: r.kept,
      warnings: r.warnings,
      reasons: r.reasons,
      kycLinkedTo: r.kycLink?.portalOutletCode ?? null,
      // Mapping switch on only (absent otherwise — the response is unchanged for every other client).
      ...('beatId' in r ? { beatId: r.beatId ?? null, beatName: r.beatName ?? null, isr: r.isr ?? null, newOutletRef: r.newOutletRef ?? null } : {}),
    };
  }

  // ── Preview ─────────────────────────────────────────────────────────────────────────────────

  async preview(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = await this.setupClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const fmt = this.format(c);
    const { mapping, freeName } = await this.uploadSwitchesOf(clientId);
    const parsed = this.parse(file, fmt, mapping, freeName);
    const cls = await this.analyse(this.prisma, clientId, campaignId, parsed.rows, mapping);
    // Every row not applied: parse rejects + shared-list-mobile rejects (owner 2026-11-30) + conflicts.
    const rejected = ScratchOutletsService.allRejected(parsed.rejected, cls.rejectedRows);
    const rejectedRows = ScratchOutletsService.stored(rejected, cls.conflictRows);

    const previewId = `pv${randomBytes(12).toString('hex')}`;
    // Stale-tab guard: a newer preview replaces any open one of this campaign.
    await this.prisma.scratchOutletUpload.updateMany({
      where: { clientId, campaignId, status: 'PREVIEWED' },
      data: { status: 'DISCARDED', previewId: null },
    });
    const up = await this.prisma.scratchOutletUpload.create({
      data: {
        clientId,
        campaignId,
        fileName: (file!.originalname || 'outlets.xlsx').slice(0, 200),
        fileSha256: parsed.sha256,
        previewId,
        status: 'PREVIEWED',
        rowsInFile: parsed.rowsInFile,
        createdCount: cls.newRows.length,
        updatedCount: cls.updateRows.length,
        rejectedCount: rejectedRows.length,
        rejectedRows: rejectedRows as unknown as Prisma.InputJsonValue,
        uploadedById: user.sub,
      },
    });

    const all = [...cls.newRows, ...cls.updateRows, ...cls.unchangedRows];
    const cap = (xs: ClassifiedScratchOutletRow[]) => ({ rows: xs.slice(0, PREVIEW_ROW_CAP).map(ScratchOutletsService.view), total: xs.length, truncated: xs.length > PREVIEW_ROW_CAP });
    return {
      previewId,
      uploadId: up.id,
      fileName: up.fileName,
      fileSha256: parsed.sha256,
      campaign: { id: c.id, code: c.code, name: c.name },
      formatHint: fmt.hint,
      ...(mapping ? { mappingEnabled: true } : {}),
      rowsInFile: parsed.rowsInFile,
      blankRows: parsed.blankRows,
      counts: {
        new: cls.newRows.length,
        update: cls.updateRows.length,
        unchanged: cls.unchangedRows.length,
        rejected: rejected.length,
        conflict: cls.conflictRows.length,
        warnings: all.filter((r) => r.warnings.length).length,
        kept: all.filter((r) => r.kept.length).length,
        kycLinked: [...cls.newRows, ...cls.updateRows].filter((r) => r.data.matchedOutletId).length,
        mobileChanges: ScratchOutletsService.mobileChanges(cls.updateRows).length,
      },
      // Owner 2026-12-07: every outlet whose list mobile changes — the OTP for its next redemption goes to the new number.
      mobileChanges: ScratchOutletsService.mobileChanges(cls.updateRows),
      rejected,
      conflicts: cls.conflictRows.map(ScratchOutletsService.view),
      warnings: all.filter((r) => r.warnings.length || r.kept.length).map(ScratchOutletsService.view),
      newRows: cap(cls.newRows),
      updateRows: cap(cls.updateRows),
      unchangedRows: cap(cls.unchangedRows),
    };
  }

  // ── Confirm ─────────────────────────────────────────────────────────────────────────────────

  async confirm(user: JwtPayload, campaignId: string, previewId: string, file: Express.Multer.File | undefined) {
    const clientId = await this.setupClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const fmt = this.format(c);
    const { mapping, freeName } = await this.uploadSwitchesOf(clientId);
    const parsed = this.parse(file, fmt, mapping, freeName);

    return this.prisma.$transaction(
      async (tx) => {
        // Serialise uploads of this campaign (a redemption creating an outlet on the spot is handled below).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
        const up = await tx.scratchOutletUpload.findFirst({ where: { clientId, campaignId, previewId } });
        if (!up) {
          throw new ConflictException('This preview is no longer current — a newer file was previewed for this campaign, or it was discarded. Preview the file again.');
        }
        if (up.status === 'CONFIRMED') {
          return {
            repeat: true,
            uploadId: up.id,
            created: up.createdCount,
            updated: up.updatedCount,
            unchanged: null as number | null,
            notApplied: up.rejectedCount,
            rejected: ((up.rejectedRows as unknown as StoredRejectedRow[]) ?? []).filter((r) => r.kind !== 'CONFLICT'),
            conflicts: ((up.rejectedRows as unknown as StoredRejectedRow[]) ?? []).filter((r) => r.kind === 'CONFLICT'),
            warnings: [] as ReturnType<typeof ScratchOutletsService.view>[],
            mobileChanges: [] as ReturnType<typeof ScratchOutletsService.mobileChanges>,
          };
        }
        if (up.status !== 'PREVIEWED') throw new ConflictException('This preview was discarded. Preview the file again.');
        if (up.fileSha256 !== parsed.sha256) {
          throw new BadRequestException('This is not the file that was previewed (or it changed since). Preview it again before confirming.');
        }

        // Pre-migration rows get their name keys here, under the EXCLUSIVE upload lock (re-audit N2).
        if (mapping) await fillOutletKeys(tx, clientId, campaignId);
        const cls = await this.analyse(tx, clientId, campaignId, parsed.rows, mapping);
        const conflicts = [...cls.conflictRows];
        const rejectedCls = [...cls.rejectedRows];
        const applied: ClassifiedScratchOutletRow[] = [];
        let created = 0;
        let updated = 0;

        // NEW rows. A rep may have created one of these outlets on the spot since we read (D6): those are re-classified
        // against the fresh row and go through the update path (never skipped silently).
        let toUpdate = [...cls.updateRows];
        for (const part of chunks(cls.newRows)) {
          const res = await tx.scratchOutlet.createMany({
            data: part.map((r) => ({
              clientId,
              campaignId,
              outletCode: r.outletCode,
              outletCodeKey: r.outletCodeKey,
              ...r.data,
              // Canonical name / beat keys (outletTextKey) on every write, all clients (re-audit S6).
              ...outletKeysFor({ name: r.data.name ?? null, beatName: r.data.beatName ?? null }),
              uploadExtra: (r.data.uploadExtra ?? Prisma.DbNull) as Prisma.InputJsonValue,
              inList: true,
              lastUploadId: up.id,
              createdByUserId: user.sub,
            })),
            skipDuplicates: true,
          });
          if (res.count === part.length) {
            created += part.length;
            applied.push(...part);
            continue;
          }
          const mine = await tx.scratchOutlet.findMany({
            where: { clientId, campaignId, outletCodeKey: { in: part.map((r) => r.outletCodeKey) }, lastUploadId: up.id },
            select: { outletCodeKey: true },
          });
          const mineKeys = new Set(mine.map((m) => m.outletCodeKey));
          created += mineKeys.size;
          applied.push(...part.filter((r) => mineKeys.has(r.outletCodeKey)));
          const raced = new Set(part.filter((r) => !mineKeys.has(r.outletCodeKey)).map((r) => r.outletCodeKey));
          const again = await this.analyse(tx, clientId, campaignId, parsed.rows.filter((r) => raced.has(r.outletCodeKey)), mapping);
          conflicts.push(...again.conflictRows);
          rejectedCls.push(...again.rejectedRows);
          toUpdate = toUpdate.concat(again.updateRows);
          applied.push(...again.unchangedRows);
        }

        // UPDATE rows — conditional on the bound mobile we classified against (a redemption binding a mobile meanwhile
        // must not end up with a different list mobile — M4). On a miss: re-classify that row once.
        for (const r of toUpdate) {
          const ok = await this.applyUpdate(tx, clientId, campaignId, up.id, r, mapping);
          if (ok) {
            updated++;
            applied.push(r);
            continue;
          }
          const row = parsed.rows.find((p) => p.outletCodeKey === r.outletCodeKey)!;
          const again = await this.analyse(tx, clientId, campaignId, [row], mapping);
          const fresh = again.updateRows[0];
          if (again.rejectedRows.length) rejectedCls.push(...again.rejectedRows);
          else if (again.conflictRows.length) conflicts.push(...again.conflictRows);
          else if (fresh && (await this.applyUpdate(tx, clientId, campaignId, up.id, fresh, mapping))) {
            updated++;
            applied.push(fresh);
          } else if (again.unchangedRows.length) applied.push(...again.unchangedRows);
          else {
            conflicts.push({
              ...r,
              kind: 'CONFLICT',
              reasons: ['This outlet changed while the upload was being saved (it was just redeemed). Not applied — upload the file again.'],
            });
          }
        }

        const rejected = ScratchOutletsService.allRejected(parsed.rejected, rejectedCls);
        const rejectedRows = ScratchOutletsService.stored(rejected, conflicts);
        const claimed = await tx.scratchOutletUpload.updateMany({
          where: { id: up.id, clientId, status: 'PREVIEWED', previewId },
          data: { status: 'CONFIRMED' },
        });
        if (claimed.count !== 1) throw new ConflictException('This preview is no longer current. Preview the file again.');
        await tx.scratchOutletUpload.update({
          where: { id: up.id },
          data: {
            confirmedAt: new Date(),
            createdCount: created,
            updatedCount: updated,
            rejectedCount: rejectedRows.length,
            rejectedRows: rejectedRows as unknown as Prisma.InputJsonValue,
          },
        });
        const unchanged = cls.unchangedRows.length;
        // Owner 2026-12-07: one audit row per outlet whose list mobile actually changed (old → new, who, which upload).
        const mobileChanged = applied.filter((r) => r.kind === 'UPDATE' && r.mobileChange && r.existingId);
        for (const part of chunks(mobileChanged)) {
          await tx.auditLog.createMany({
            data: part.map((r) => ({
              actorId: user.sub,
              action: 'UPDATE' as const,
              entityType: 'ScratchOutlet',
              entityId: r.existingId!,
              oldValues: { uploadMobile: r.mobileChange!.from },
              newValues: { uploadMobile: r.mobileChange!.to },
              metadata: {
                reason: 'OUTLET_LIST_UPLOAD',
                clientId,
                campaignId,
                outletCode: r.outletCode,
                uploadId: up.id,
                actorRole: user.role,
                assumed: user.assumed === true,
              },
            })),
          });
        }
        // Mapping switch: one audit row per outlet whose ISR mapping changed or that was given its Outlet ID (who may
        // redeem it changes / its identity in every report changes).
        const mappingChanged = applied.filter((r) => r.kind === 'UPDATE' && r.existingId && ('mappedSalesUserId' in r.data || 'outletCodeKey' in r.data));
        // 194R "record now, carry over" (owner 2026-12-08): an outlet given its real ID takes its register rows + payee
        // with it (recorded under NOID-<id> until now) — same transaction as the ID write, audited per outlet.
        const tdsCarriedOver: Array<{ outletCode: string } & NoIdCarryOverResult> = [];
        // ONE batched carry-over for every outlet this upload gives its ID (S6).
        const giving = applied.filter((x) => x.kind === 'UPDATE' && x.existingId && 'outletCodeKey' in x.data);
        const moved = await carryOverManyNoIdTds(tx, {
          clientId,
          campaignId,
          uploadId: up.id,
          actorId: user.sub,
          actorRole: user.role,
          assumed: user.assumed === true,
          items: giving.map((r) => ({ outletId: r.existingId!, newCode: r.data.outletCode! })),
        });
        giving.forEach((r, i) => {
          const res = moved[i];
          if (res.registerRows || res.payee !== 'NONE' || res.ambiguous) tdsCarriedOver.push({ outletCode: r.data.outletCode!, ...res });
        });
        for (const part of chunks(mappingChanged)) {
          await tx.auditLog.createMany({
            data: part.map((r) => ({
              actorId: user.sub,
              action: 'UPDATE' as const,
              entityType: 'ScratchOutlet',
              entityId: r.existingId!,
              newValues: {
                ...('mappedSalesUserId' in r.data ? { mappedSalesUserId: r.data.mappedSalesUserId ?? null } : {}),
                ...('outletCodeKey' in r.data ? { outletCode: r.data.outletCode } : {}),
              },
              metadata: { reason: 'OUTLET_LIST_UPLOAD_MAPPING', clientId, campaignId, outletCode: r.outletCode, uploadId: up.id, changes: r.changes, actorRole: user.role, assumed: user.assumed === true },
            })),
          });
        }
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'IMPORT',
            entityType: 'ScratchOutletUpload',
            entityId: up.id,
            newValues: { campaignId, created, updated, unchanged, rejected: rejected.length, conflicts: conflicts.length, mobileChanges: mobileChanged.length, rowsInFile: parsed.rowsInFile },
            // actorId = the signed-in user (client admin or Gifsy admin); actorRole says which (owner 2026-12-07).
            metadata: { clientId, fileSha256: parsed.sha256, actorRole: user.role, assumed: user.assumed === true },
          },
        });
        const withNotes = applied.filter((r) => r.warnings.length || r.kept.length).map(ScratchOutletsService.view);
        return {
          repeat: false,
          uploadId: up.id,
          created,
          updated,
          unchanged: unchanged as number | null,
          notApplied: rejectedRows.length,
          rejected: rejectedRows.filter((r) => r.kind === 'REJECTED'),
          conflicts: conflicts.map(ScratchOutletsService.view),
          warnings: withNotes,
          mobileChanges: ScratchOutletsService.mobileChanges(mobileChanged),
          // Mapping switch only: 194R register rows moved to the outlets' new IDs (shown on the result).
          ...(tdsCarriedOver.length ? { tdsCarriedOver } : {}),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 180_000, maxWait: 10_000 },
    );
  }

  private async applyUpdate(tx: Prisma.TransactionClient, clientId: string, campaignId: string, uploadId: string, r: ClassifiedScratchOutletRow, mapping = false): Promise<boolean> {
    const data: Prisma.ScratchOutletUpdateManyMutationInput = {
      ...r.data,
      // Keys follow every name / beat write (outlet-mapping.ts outletKeysFor — only the fields this row sets).
      ...outletKeysFor({ ...('name' in r.data ? { name: r.data.name ?? null } : {}), ...('beatName' in r.data ? { beatName: r.data.beatName ?? null } : {}) }),
      lastUploadId: uploadId,
    } as Prisma.ScratchOutletUpdateManyMutationInput;
    if ('uploadExtra' in r.data) data.uploadExtra = (r.data.uploadExtra ?? Prisma.DbNull) as Prisma.InputJsonValue;
    // A blank-ID outlet being given its Outlet ID: only while it still has no ID (a second upload can't re-assign it).
    const where: Prisma.ScratchOutletWhereInput = { id: r.existingId!, clientId, campaignId, boundMobile: r.expectBoundMobile };
    if ('outletCodeKey' in r.data) where.outletCode = '';
    try {
      const res = await tx.scratchOutlet.updateMany({ where, data });
      return res.count === 1;
    } catch (e) {
      // The Outlet ID was taken by another outlet a moment ago (a rep added it on the spot) — loud, nothing is saved.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Outlet ID ${r.outletCode} was just added to this campaign by someone else, so the new outlet can't take it. Nothing was saved — preview the file again.`);
      }
      throw e;
    }
  }

  // ── Setup reads ─────────────────────────────────────────────────────────────────────────────

  async list(user: JwtPayload, campaignId: string, q: { q?: string; list?: 'ALL' | 'IN_LIST' | 'NOT_IN_LIST'; page?: number; pageSize?: number }) {
    const clientId = await this.setupClient(user);
    const campaign = await this.campaign(this.prisma, clientId, campaignId);
    const mapping = await this.mappingOn(clientId);
    const where: Prisma.ScratchOutletWhereInput = { clientId, campaignId };
    if (q.list === 'IN_LIST') where.inList = true;
    if (q.list === 'NOT_IN_LIST') where.inList = false;
    const s = q.q?.trim();
    if (s) {
      // On the stored outlet ID (not the key — a blank-ID outlet's synthetic key must never match a search).
      where.OR = [{ outletCode: { contains: s, mode: 'insensitive' } }, { name: { contains: s, mode: 'insensitive' } }, { uploadMobile: { contains: s } }];
      if (mapping) where.OR.push({ beatName: { contains: s, mode: 'insensitive' } }, { beatId: { contains: s, mode: 'insensitive' } }, { id: s });
    }
    const pageSize = Math.min(Math.max(q.pageSize ?? 50, 1), 200);
    const page = Math.max(q.page ?? 1, 1);
    const [total, rows] = await Promise.all([
      this.prisma.scratchOutlet.count({ where }),
      this.prisma.scratchOutlet.findMany({
        where,
        orderBy: { outletCodeKey: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          outletCode: true,
          name: true,
          nameSource: true,
          inList: true,
          uploadMobile: true,
          uploadZone: true,
          matchedOutletId: true,
          boundMobile: true,
          upiId: true,
          clubId: true,
          cardsIssued: true,
          cumulativeCases: true,
          updatedAt: true,
          beatId: true,
          beatName: true,
          mappedSalesUserId: true,
          tdsSameAsOutletId: true,
        },
      }),
    ]);
    const isrById = mapping ? await this.isrLabels(this.prisma, clientId, [...new Set(rows.map((r) => r.mappedSalesUserId).filter((x): x is string => !!x))]) : null;
    // Gifsy only (owner 2026-12-08): "same shop as" targets + which rows have an undoable ID / same-shop move.
    const gifsy = mapping && user.role === 'GIFSY_ADMIN';
    const sameAsIds = gifsy ? [...new Set(rows.map((r) => r.tdsSameAsOutletId).filter((x): x is string => !!x))] : [];
    const sameAs = new Map(
      (sameAsIds.length ? await this.prisma.scratchOutlet.findMany({ where: { clientId, id: { in: sameAsIds } }, select: { id: true, outletCode: true, name: true } }) : []).map((x) => [x.id, x]),
    );
    const undoable = gifsy ? await this.undoableCarryOvers(clientId, rows.map((r) => r.id)) : new Map<string, { id: string; kind: string }>();
    return {
      total,
      page,
      pageSize,
      /** How `cumulativeCases` reads (scratch/measure.ts): CASES = cases; VALUE_INR = total purchase value in ₹. */
      measure: measureOf(campaign.settings),
      ...(mapping ? { mappingEnabled: true } : {}),
      rows: rows.map((r) => ({
        id: r.id,
        outletCode: r.outletCode,
        name: r.name,
        nameLocked: r.nameSource === 'UPLOAD',
        inList: r.inList,
        // The uploader (Gifsy admin or the brand's client admin) sees the list mobile in full; the bound mobile masked.
        listMobile: r.uploadMobile,
        boundMobileMasked: maskMobile(r.boundMobile),
        zone: r.uploadZone,
        kycLinked: !!r.matchedOutletId,
        hasUpi: !!r.upiId,
        redeemed: !!(r.boundMobile || r.clubId),
        cardsIssued: r.cardsIssued,
        cumulativeCases: r.cumulativeCases.toString(),
        updatedAt: r.updatedAt,
        ...(isrById
          ? {
              noIdYet: isBlankIdOutlet(r),
              // The ref head office puts in the upload to give a blank-ID outlet its Outlet ID.
              newOutletRef: isBlankIdOutlet(r) ? r.id : null,
              beatId: r.beatId,
              beatName: r.beatName,
              isr: r.mappedSalesUserId ? (isrById.get(r.mappedSalesUserId) ?? 'a removed sales user') : null,
              ...(gifsy
                ? {
                    sameShopAs: r.tdsSameAsOutletId ? { outletCode: sameAs.get(r.tdsSameAsOutletId)?.outletCode ?? null, name: sameAs.get(r.tdsSameAsOutletId)?.name ?? null } : null,
                    undo: undoable.get(r.id) ?? null,
                  }
                : {}),
            }
          : {}),
      })),
    };
  }

  // ── Gifsy-only 194R actions (owner 2026-12-08) ──────────────────────────────────────────────────

  /** Gifsy only: an assumed GIFSY_ADMIN (head office never — these move 194R register rows). */
  private gifsyClient(user: JwtPayload): string {
    if (user.role !== 'GIFSY_ADMIN') throw new ForbiddenException('Only Gifsy can do this.');
    return this.setupClient(user);
  }

  private static reasonOf(raw: string | undefined): string {
    const r = (raw ?? '').trim();
    if (r.length < 5) throw new BadRequestException('Give a reason (at least 5 characters).');
    if (r.length > 500) throw new BadRequestException('The reason is longer than 500 characters.');
    return r;
  }

  /** The latest carry-over of each outlet that is not undone yet (one batched read) — what "Undo" would reverse. */
  private async undoableCarryOvers(clientId: string, outletIds: string[]): Promise<Map<string, { id: string; kind: string }>> {
    const out = new Map<string, { id: string; kind: string }>();
    if (!outletIds.length) return out;
    const rows = await this.prisma.auditLog.findMany({
      where: { entityType: { in: [CARRY_OVER_AUDIT, CARRY_OVER_UNDO_AUDIT] }, entityId: { in: outletIds }, metadata: { path: ['clientId'], equals: clientId } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, entityId: true, entityType: true, newValues: true },
    });
    const seen = new Set<string>();
    for (const r of rows) {
      if (!r.entityId || seen.has(r.entityId)) continue;
      seen.add(r.entityId); // only the LATEST event of each outlet counts
      if (r.entityType === CARRY_OVER_AUDIT) out.set(r.entityId, { id: r.id, kind: String((r.newValues as { kind?: string } | null)?.kind ?? 'ID_GIVEN') });
    }
    return out;
  }

  /**
   * Gifsy: "This new outlet is the same shop as X" — a no-ID outlet's 194R register rows + payee move to outlet X's ID
   * (same PAN / FY rules as the ID carry-over), and its later prizes are recorded under X (recorder follows
   * tdsSameAsOutletId). One transaction, serialised with outlet-list uploads; audited (the carry-over row + this).
   */
  async sameShop(user: JwtPayload, campaignId: string, outletId: string, body: { outletCode?: string; reason?: string }) {
    const clientId = this.gifsyClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    if (!(await this.mappingOn(clientId))) throw new NotFoundException('Outlet beats + ISR mapping is not switched on for this brand.');
    const reason = ScratchOutletsService.reasonOf(body.reason);
    const code = (body.outletCode ?? '').trim();
    if (!code) throw new BadRequestException('Enter the Outlet ID of the shop this new outlet is.');
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
        const o = await tx.scratchOutlet.findFirst({ where: { id: outletId, clientId, campaignId }, select: { id: true, outletCode: true, name: true, tdsSameAsOutletId: true } });
        if (!o) throw new NotFoundException('Outlet not found in this campaign.');
        if (o.outletCode) throw new ConflictException(`This outlet already has Outlet ID ${o.outletCode} — "same shop" is only for a new outlet with no ID.`);
        if (o.tdsSameAsOutletId) throw new ConflictException('This outlet is already marked as the same shop as another outlet — undo that first.');
        const x = await tx.scratchOutlet.findFirst({ where: { clientId, campaignId, outletCodeKey: outletCodeKeyOf(code) }, select: { id: true, outletCode: true, name: true } });
        if (!x || !x.outletCode) throw new NotFoundException(`No outlet with Outlet ID ${code} in this campaign.`);
        if (x.id === o.id) throw new BadRequestException('Choose a different outlet.');
        const res = await carryOverNoIdTds(tx, {
          clientId,
          campaignId,
          outletId: o.id,
          newCode: x.outletCode,
          actorId: user.sub,
          actorRole: user.role,
          assumed: user.assumed === true,
          kind: 'SAME_SHOP',
          sameAsOutletId: x.id,
          reason,
        });
        await tx.scratchOutlet.update({ where: { id: o.id }, data: { tdsSameAsOutletId: x.id } });
        return { outletId: o.id, sameShopAs: { outletCode: x.outletCode, name: x.name }, tds: res };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60_000, maxWait: 10_000 },
    );
  }

  /**
   * Gifsy: "Undo wrong ID" (or undo "same shop") — reverses the outlet's LATEST carry-over from its audit snapshot:
   * the 194R rows + payee go back to NOID-<id>, and the outlet is a no-ID outlet again (ID_GIVEN: its ID is removed,
   * so head office can give the right one) / no longer "same shop" (SAME_SHOP). Refused when the outlet changed since.
   */
  async undoId(user: JwtPayload, campaignId: string, outletId: string, body: { reason?: string }) {
    const clientId = this.gifsyClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    if (!(await this.mappingOn(clientId))) throw new NotFoundException('Outlet beats + ISR mapping is not switched on for this brand.');
    const reason = ScratchOutletsService.reasonOf(body.reason);
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
        const o = await tx.scratchOutlet.findFirst({ where: { id: outletId, clientId, campaignId }, select: { id: true, outletCode: true, tdsSameAsOutletId: true } });
        if (!o) throw new NotFoundException('Outlet not found in this campaign.');
        // B1 (audit 2026-12-08): other new outlets marked "same shop" as THIS one have their 194R under this ID —
        // undoing it would leave theirs under a wrong ID and split their TDS. Refuse, naming them.
        const dependants = await tx.scratchOutlet.findMany({ where: { clientId, tdsSameAsOutletId: o.id }, select: { id: true, name: true }, take: 20 });
        if (dependants.length) {
          throw new ConflictException(
            `Other new outlets are marked "same shop" as this outlet — undo "same shop" for ${dependants.map((d) => d.name ?? `ref ${d.id}`).join(', ')} first. Nothing was undone.`,
          );
        }
        const last = await tx.auditLog.findFirst({
          where: { entityType: { in: [CARRY_OVER_AUDIT, CARRY_OVER_UNDO_AUDIT] }, entityId: o.id, metadata: { path: ['clientId'], equals: clientId } },
          orderBy: { createdAt: 'desc' },
          select: { id: true, entityType: true, oldValues: true, newValues: true, createdAt: true },
        });
        if (!last || last.entityType !== CARRY_OVER_AUDIT) throw new ConflictException('Nothing to undo — this outlet was not given an ID by an upload or marked "same shop".');
        const nv = (last.newValues ?? {}) as { kind?: string; outletCode?: string };
        const kind = nv.kind ?? 'ID_GIVEN';
        if (kind === 'ID_GIVEN' && o.outletCode !== nv.outletCode) {
          throw new ConflictException(`This outlet's ID is now ${o.outletCode || 'blank'}, not ${nv.outletCode} — nothing was undone.`);
        }
        if (kind === 'SAME_SHOP' && !o.tdsSameAsOutletId) throw new ConflictException('This outlet is not marked "same shop" any more — nothing was undone.');
        const tds = await undoCarryOverTds(tx, { clientId, campaignId, outletId: o.id, actorId: user.sub, actorRole: user.role, assumed: user.assumed === true, reason, carryOver: last });
        await tx.scratchOutlet.update({
          where: { id: o.id },
          data: kind === 'ID_GIVEN' ? { outletCode: '', outletCodeKey: newBlankIdOutletKey() } : { tdsSameAsOutletId: null },
        });
        return { outletId: o.id, kind, removedOutletId: kind === 'ID_GIVEN' ? nv.outletCode : null, tds };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60_000, maxWait: 10_000 },
    );
  }

  /**
   * "Possible duplicate outlets" (head office / Gifsy, mapping switch ON only — audit 2026-12-08): outlets of the SAME
   * beat whose names match (same / similar words / one inside the other). NON-blocking — a list to check by hand
   * (a rep-added outlet may be a shop already in the list). Tenant + campaign scoped; capped and said so.
   */
  async duplicates(user: JwtPayload, campaignId: string) {
    const clientId = await this.setupClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    if (!(await this.mappingOn(clientId))) throw new NotFoundException('Outlet beats + ISR mapping is not switched on for this brand.');
    // Every outlet with a name — those with no beat are compared by name across beats and counted (never skipped).
    const rows = await this.prisma.scratchOutlet.findMany({
      where: { clientId, campaignId, NOT: { name: null } },
      select: { id: true, outletCode: true, name: true, beatName: true },
    });
    const out = possibleDuplicates(rows);
    const view = (o: { id: string; outletCode: string; name: string | null }) => ({ id: o.id, outletCode: o.outletCode || null, noIdYet: !o.outletCode, newOutletRef: o.outletCode ? null : o.id, name: o.name });
    return {
      checkedOutlets: rows.length,
      truncated: out.truncated,
      beatsNotChecked: out.beatsNotChecked,
      outletsWithoutBeat: out.outletsWithoutBeat,
      beatMax: out.beatMax,
      pairs: out.pairs.map((p) => ({ beat: p.beat, why: p.why, a: view(p.a), b: view(p.b) })),
    };
  }

  async uploads(user: JwtPayload, campaignId: string) {
    const clientId = await this.setupClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    const ups = await this.prisma.scratchOutletUpload.findMany({
      where: { clientId, campaignId, status: 'CONFIRMED' },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, fileName: true, rowsInFile: true, createdCount: true, updatedCount: true, rejectedCount: true, rejectedRows: true, confirmedAt: true, uploadedById: true },
    });
    // Uploader name + "Head office" / "Gifsy" (owner 2026-12-07). Ids come from this tenant's own uploads; a Gifsy
    // uploader's user row belongs to the Gifsy tenant, so the lookup is by id only (name + role, nothing else).
    const ids = [...new Set(ups.map((u) => u.uploadedById).filter(Boolean))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, role: true } }) : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return ups.map((u) => {
      const who = byId.get(u.uploadedById);
      return {
        ...u,
        rejectedRows: (u.rejectedRows as unknown as StoredRejectedRow[]) ?? [],
        uploadedBy: who ? { name: who.name, role: who.role, label: uploaderLabel(who.role) } : null,
      };
    });
  }

  // ── Lookup (redeem form, SALES) ─────────────────────────────────────────────────────────────

  /**
   * Lookup by outlet ID (the redeem form) — or, with the mapping switch on, by the internal id the search dropdown
   * returned (`outletId`; the only way to reach a blank-ID outlet). Switch on and the rep may NOT redeem the outlet
   * (mapped to an ISR outside their downline) ⇒ `mapping.allowed = false` + the plain refusal, and NO mobile / club /
   * progress is returned. Switch off ⇒ exactly the old response.
   */
  async lookup(user: JwtPayload, campaignId: string, rawCode: string | undefined, outletId?: string) {
    const clientId = await this.salesClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const mapping = await this.mappingOn(clientId);
    const byId = mapping && !!outletId?.trim();
    const code = (rawCode ?? '').trim();
    if (!byId) {
      if (!code) throw new BadRequestException('Enter the outlet ID.');
      if (code.length > OUTLET_ID_MAX_CHARS) throw new BadRequestException(`Outlet ID is longer than ${OUTLET_ID_MAX_CHARS} characters.`);
    }
    const o = await this.prisma.scratchOutlet.findFirst({
      where: byId ? { clientId, campaignId, id: outletId!.trim() } : { clientId, campaignId, outletCodeKey: outletCodeKeyOf(code) },
      select: {
        id: true,
        outletCode: true,
        name: true,
        nameSource: true,
        inList: true,
        uploadMobile: true,
        boundMobile: true,
        cumulativeCases: true,
        cardsIssued: true,
        beatId: true,
        beatName: true,
        mappedSalesUserId: true,
        club: { select: { id: true, name: true, capPerOutlet: true } },
      },
    });
    if (byId && !o) throw new NotFoundException('Outlet not found in this campaign.');
    let reason: string | null = null;
    let hint: string | null = null;
    try {
      const fmt = compileOutletIdFormat(c);
      hint = fmt.hint;
      // A blank-ID outlet has no ID to check (it is given one later by head office).
      if (!byId) reason = checkOutletIdFormat(code, fmt);
      else reason = isBlankIdOutlet(o!) ? null : checkOutletIdFormat(o!.outletCode, fmt);
    } catch (e) {
      reason = (e as Error).message;
    }
    let mappingInfo: { allowed: boolean; refusal: string | null; mappedToYou: boolean; mapped: boolean } | null = null;
    if (mapping) {
      const { salesUserId, downline, wholeTenant } = await this.callerDownline(this.prisma, clientId, user.sub, user.role);
      const allowed = !o || mayRedeemOutlet({ salesUserId, wholeTenant }, o, downline);
      mappingInfo = {
        allowed,
        refusal: allowed ? null : OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE,
        mappedToYou: !!o?.mappedSalesUserId && o.mappedSalesUserId === salesUserId,
        mapped: !!o?.mappedSalesUserId,
      };
    }
    // Refused ⇒ ONLY the refusal (audit 2026-12-08): nothing about the outlet — no name, mobile, club or progress.
    if (mappingInfo?.allowed === false) return { mapping: mappingInfo };
    // "Hide the tier from reps and outlets" (owner 2026-12-07): a SALES_ISR on a tenant with the switch ON never gets the
    // outlet's club (nor its cap, which would hint at it).
    const hideTier =
      user.role === TIER_HIDDEN_ROLE &&
      hidesTierFor(user.role, (await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } }))?.features);
    return {
      outletCode: o ? o.outletCode : code,
      exists: !!o,
      inList: o?.inList ?? false,
      name: o?.name ?? null,
      nameLocked: o?.nameSource === 'UPLOAD',
      hasListMobile: !!o?.uploadMobile,
      // In FULL — owner decision 2026-11-30 (plan §2, walkthrough #2 F-e): staff see the outlet mobile unmasked.
      listMobile: o?.uploadMobile ?? null,
      boundMobile: o?.boundMobile ?? null,
      club: !hideTier && o?.club ? { id: o.club.id, name: o.club.name } : null,
      // The club's cap would hint at the tier too — left out with it.
      capPerOutlet: hideTier ? null : (o?.club?.capPerOutlet ?? null),
      cumulativeCases: o ? o.cumulativeCases.toString() : '0',
      /** How `cumulativeCases` reads, and what the rep types (scratch/measure.ts). */
      measure: measureOf(c.settings),
      cardsIssued: o?.cardsIssued ?? 0,
      format: { ok: reason === null, reason, hint },
      ...(mappingInfo
        ? { id: o?.id ?? null, noIdYet: !!o && isBlankIdOutlet(o), beatId: o?.beatId ?? null, beatName: o?.beatName ?? null, mapping: mappingInfo }
        : {}),
    };
  }

  // ── Search (redeem dropdown, SALES; both switch modes) ───────────────────────────────────────

  /**
   * Redeem-form outlet search (one-screen redeem, owner 2026-12-09). Matches the outlet ID by PREFIX (any case) or the
   * name by CONTAINS on the canonical name key (outletTextKey — NFKC, punctuation / spaces ignored, any case; a row
   * whose key is not filled yet falls back to a plain any-case name match). Rows whose canonical name EQUALS the typed
   * text come first (`exactNameMatch`). Tenant + campaign scoped; at most `limit` (≤ 20) rows + `hasMore`.
   *  - Switch ON ("Outlet beats + ISR mapping"): ONLY outlets the rep may redeem — mapped to them / their downline
   *    (head of sales: every mapped outlet), then unmapped ones; never another ISR's mapped outlet. Unchanged scoping.
   *    Empty q still lists them (the older dropdown opens on focus).
   *  - Switch OFF: any outlet of the campaign's list that has an outlet ID (a blank-ID outlet can only be picked by id,
   *    which the OFF redeem path does not take). q is required (≥ 1 char) — an empty q returns no rows (no browsing
   *    of the whole list).
   * Mobiles: only a masked hint (`••••3210`, registered mobile else the one already linked) — the lookup of the
   * picked outlet returns the full number. Switch OFF: mobileHint, cumulativeCases and cardsIssued are null (data
   * minimisation — a rep must not list other reps' outlets' figures).
   *
   * Row shape (both modes): { id, outletId (= id), outletCode | null, noIdYet, name, beatId, beatName, inList,
   *   mapped: 'YOU'|'TEAM'|'UNMAPPED'|null, tag: 'MINE'|'TEAM'|'OPEN'|null, mobileHint, exactNameMatch,
   *   cumulativeCases | null, cardsIssued | null }  — `mapped` / `tag` / `mobileHint` / `cumulativeCases` /
   *   `cardsIssued` are null when the switch is OFF.
   */
  async search(user: JwtPayload, campaignId: string, rawQ: string | undefined, rawLimit?: number) {
    const clientId = this.salesClient(user);
    const campaign = await this.campaign(this.prisma, clientId, campaignId);
    const measure = measureOf(campaign.settings);
    const mapping = await this.mappingOn(clientId);
    // Switch ON: the rep's reach. Switch OFF: still an ACTIVE sales profile of this brand (same 403 as ON).
    const reach = mapping
      ? await this.callerDownline(this.prisma, clientId, user.sub, user.role)
      : { ...(await this.activeSalesUser(clientId, user.sub)), downline: new Set<string>(), wholeTenant: false };
    const q = (rawQ ?? '').trim().slice(0, SEARCH_Q_MAX);
    const limit = Math.min(Math.max(Math.trunc(Number.isFinite(rawLimit) ? (rawLimit as number) : SCRATCH_OUTLET_SEARCH_DEFAULT_LIMIT), 1), SCRATCH_OUTLET_SEARCH_MAX_LIMIT);
    const qKey = outletTextKey(q);
    const qNameKey = outletNameKey(q);
    if (!mapping && !q) return { q, mapping, measure, hasMore: false, exactNameMatch: false, rows: [] };

    const base: Prisma.ScratchOutletWhereInput = { clientId, campaignId, ...(mapping ? {} : { outletCode: { not: '' } }) };
    const matches: Prisma.ScratchOutletWhereInput[] = [];
    if (q) {
      // On the stored outlet ID, never the key (a blank-ID outlet's synthetic key must not match).
      matches.push({ outletCode: { startsWith: q, mode: 'insensitive' } });
      if (qKey) matches.push({ nameKey: { contains: qKey } });
      // A symbols / emoji-only search (free outlet names, owner 2026-12-16) looks inside the exact-text keys.
      else if (qNameKey?.startsWith(EXACT_NAME_KEY_PREFIX)) matches.push({ nameKey: { contains: qNameKey.slice(EXACT_NAME_KEY_PREFIX.length) } });
      matches.push({ nameKey: null, name: { contains: q, mode: 'insensitive' } });
    }
    const select = {
      id: true,
      outletCode: true,
      name: true,
      nameKey: true,
      beatId: true,
      beatName: true,
      inList: true,
      mappedSalesUserId: true,
      uploadMobile: true,
      boundMobile: true,
      cumulativeCases: true,
      cardsIssued: true,
    } as const;
    type Row = Prisma.ScratchOutletGetPayload<{ select: typeof select }>;
    const orderBy: Prisma.ScratchOutletOrderByWithRelationInput[] = [{ name: 'asc' }, { outletCodeKey: 'asc' }];
    // Switch ON: mapped-to-my-team first, then unmapped (head of sales: every mapped outlet — audit 2026-12-08).
    // Switch OFF: the whole campaign list.
    const scoped = async (where: Prisma.ScratchOutletWhereInput, take: number): Promise<Row[]> => {
      if (take <= 0) return [];
      if (!mapping) return this.prisma.scratchOutlet.findMany({ where: { ...base, ...where }, orderBy, take, select });
      const mine = await this.prisma.scratchOutlet.findMany({
        where: { ...base, ...where, mappedSalesUserId: reach.wholeTenant ? { not: null } : { in: [...reach.downline] } },
        orderBy,
        take,
        select,
      });
      const open = mine.length >= take ? [] : await this.prisma.scratchOutlet.findMany({ where: { ...base, ...where, mappedSalesUserId: null }, orderBy, take: take - mine.length, select });
      return [...mine, ...open];
    };
    // Exact canonical-name matches first (the UI suggests them on top), then the rest. A row whose key is not filled
    // yet counts as exact when its name equals q (any case).
    const exact = qKey ? await scoped({ OR: [{ nameKey: qKey }, { nameKey: null, name: { equals: q, mode: 'insensitive' } }] }, limit + 1) : [];
    const exactIds = exact.map((o) => o.id);
    const rest = await scoped(
      { ...(matches.length ? { OR: matches } : {}), ...(exactIds.length ? { id: { notIn: exactIds } } : {}) },
      limit + 1 - exact.length,
    );
    const all = [...exact, ...rest];
    const rows = all.slice(0, limit).map((o) => {
      const mapped = !mapping ? null : !o.mappedSalesUserId ? ('UNMAPPED' as const) : o.mappedSalesUserId === reach.salesUserId ? ('YOU' as const) : ('TEAM' as const);
      return {
        id: o.id,
        outletId: o.id,
        outletCode: isBlankIdOutlet(o) ? null : o.outletCode,
        noIdYet: isBlankIdOutlet(o),
        name: o.name,
        beatId: o.beatId,
        beatName: o.beatName,
        inList: o.inList,
        mapped,
        tag: mapped === null ? null : mapped === 'YOU' ? ('MINE' as const) : mapped === 'TEAM' ? ('TEAM' as const) : ('OPEN' as const),
        // Switch OFF (any rep may search the whole list): no figures or mobile hint of other reps' outlets — data
        // minimisation (owner 2026-12-09). Same keys, null values, so the reply type stays stable.
        mobileHint: mapping ? maskMobile(o.uploadMobile ?? o.boundMobile) : null,
        exactNameMatch: !!qNameKey && (o.nameKey ?? outletNameKey(o.name)) === qNameKey,
        cumulativeCases: mapping ? o.cumulativeCases.toString() : null,
        cardsIssued: mapping ? o.cardsIssued : null,
      };
    });
    // `measure`: how each row's `cumulativeCases` reads (scratch/measure.ts).
    return { q, mapping, measure, hasMore: all.length > limit, exactNameMatch: rows.some((r) => r.exactNameMatch), rows };
  }

  /** An ACTIVE sales profile of this brand (switch-OFF search — the ON path gets it from callerDownline). */
  private async activeSalesUser(clientId: string, userId: string): Promise<{ salesUserId: string }> {
    const su = await this.prisma.salesUser.findFirst({ where: { userId, clientId, deletedAt: null }, select: { id: true, isActive: true } });
    if (!su || su.isActive === false) throw new ForbiddenException('Your sales profile is not active for this brand.');
    return { salesUserId: su.id };
  }
}
