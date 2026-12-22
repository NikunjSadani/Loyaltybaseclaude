/**
 * hierarchy-persistence.ts — ported locally from
 * platform/src/lib/hierarchy-persistence.ts + the DEOLEO_HIERARCHY config +
 * the HierarchyEmployee / TenantHierarchyLevel types from platform/src/types.
 *
 * Only the persistence path used by admin/hierarchy-config PUT is ported here
 * (the large Excel validation / template generators in employee-hierarchy.ts
 * are NOT needed by the API route and are omitted).
 *
 * Persists the employee-hierarchy JSON snapshot into the RELATIONAL tables —
 * SalesHierarchyLevel, User, SalesUser — in one transaction. Tenant-scoped.
 * Idempotent.
 */

import { BadRequestException } from '@nestjs/common';
import type { Prisma, UserRole } from '@prisma/client';
import { isBajajTenant, rungDisplayLabel } from '../common/hierarchy-labels';
import {
  isSideLevel,
  isZonalLevel,
  NSM_LEVEL_CODE,
  SIDE_LEVEL_CODES,
  ZONAL_DEFAULT_LABEL,
  ZONAL_LEVEL_CODE,
  zonalReportingTargetId,
} from '../sales/zonal';

// ─── Ported types (from platform/src/types) ───────────────────────────────────

export interface TenantHierarchyLevel {
  tenantId: string;
  level: number;
  roleCode: string;
  roleLabel: string;
  isLeaf: boolean;
  isRoot: boolean;
}

export interface HierarchyEmployee {
  id: string;
  tenantId?: string;
  roleCode: string;
  roleLabel?: string;
  reportsToId: string | null;
  hierarchyPath?: string;
  name: string | null;
  mobile: string | null;
  status?: string; // 'ACTIVE' | 'PLACEHOLDER' | ...
  hasOutlets?: boolean;
  hasSubReports?: boolean;
}

// ─── Deoleo hierarchy config (tenant default) ─────────────────────────────────
// XSR < SO < ASM < RSM < ZNM < NSM
export const DEOLEO_HIERARCHY: TenantHierarchyLevel[] = [
  { tenantId: 'deoleo', level: 1, roleCode: 'XSR', roleLabel: 'XSR', isLeaf: true, isRoot: false },
  { tenantId: 'deoleo', level: 2, roleCode: 'SO', roleLabel: 'SO', isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 3, roleCode: 'ASM', roleLabel: 'ASM', isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 4, roleCode: 'RSM', roleLabel: 'RSM', isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 5, roleCode: 'ZNM', roleLabel: 'ZNM', isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 6, roleCode: 'NSM', roleLabel: 'NSM', isLeaf: false, isRoot: true },
];

// ─── Bajaj hierarchy config ───────────────────────────────────────────────────
// Same internal role CODES as Deoleo (XSR < SO < ASM < RSM < ZNM < NSM) — only the DISPLAY
// labels differ (ISR/SO/ASM/SM/ZH/NSM), per platform/docs/plans/BAJAJ-HIERARCHY-RENAME.md.
// The code→UserRole mapping (mapRoleCodeToUserRole) is keyed on the unchanged codes, so no
// change is needed there.
export const BAJAJ_HIERARCHY: TenantHierarchyLevel[] = [
  { tenantId: 'bajaj', level: 1, roleCode: 'XSR', roleLabel: 'ISR', isLeaf: true, isRoot: false },
  { tenantId: 'bajaj', level: 2, roleCode: 'SO', roleLabel: 'SO', isLeaf: false, isRoot: false },
  { tenantId: 'bajaj', level: 3, roleCode: 'ASM', roleLabel: 'ASM', isLeaf: false, isRoot: false },
  { tenantId: 'bajaj', level: 4, roleCode: 'RSM', roleLabel: 'SM', isLeaf: false, isRoot: false },
  { tenantId: 'bajaj', level: 5, roleCode: 'ZNM', roleLabel: 'ZH', isLeaf: false, isRoot: false },
  { tenantId: 'bajaj', level: 6, roleCode: 'NSM', roleLabel: 'NSM', isLeaf: false, isRoot: true },
];

/**
 * The hierarchy config for a tenant. Bajaj → BAJAJ_HIERARCHY (bajaj display labels); every other
 * tenant (incl. Deoleo) → DEOLEO_HIERARCHY. `clientId` IS the tenant slug (Client.id == slug).
 */
export function hierarchyConfigForTenant(clientId: string | null | undefined): TenantHierarchyLevel[] {
  return isBajajTenant(clientId) ? BAJAJ_HIERARCHY : DEOLEO_HIERARCHY;
}

// ─── Pure: level rows ─────────────────────────────────────────────────────────

export interface LevelRow {
  code: string;
  name: string;
  level: number;
}

/**
 * Tenant hierarchy config → the SalesHierarchyLevel rows to upsert (sorted by level).
 *
 * `code` is always the unchanged internal role code. `name` is the DISPLAY label: for a bajaj
 * tenant it is resolved from the shared label map (ISR/SO/ASM/SM/ZH/NSM) keyed on the code, so
 * a bajaj snapshot persists bajaj labels even when the caller passes DEOLEO_HIERARCHY. For every
 * other tenant (incl. Deoleo, and when `clientId` is omitted) it stays the config's own roleLabel
 * — byte-identical to before.
 */
export function buildLevelRows(
  config: TenantHierarchyLevel[],
  clientId?: string | null,
): LevelRow[] {
  const bajaj = isBajajTenant(clientId);
  return [...config]
    .sort((a, b) => a.level - b.level)
    .map((l) => ({
      code: l.roleCode,
      name: bajaj ? rungDisplayLabel(clientId, l.roleCode) : l.roleLabel,
      level: l.level,
    }));
}

// ─── Pure: fine role code → coarse UserRole bucket ────────────────────────────

export function mapRoleCodeToUserRole(roleCode: string): UserRole {
  switch (roleCode.trim().toUpperCase()) {
    // ZTMSE (owner 2026-12-10): the zonal side level's login is a ZONAL_ADMIN — never a sales ladder role.
    case ZONAL_LEVEL_CODE:
      return 'ZONAL_ADMIN';
    case 'NSM':
      return 'SALES_HO';
    case 'ZNM':
    case 'RSM':
      return 'SALES_STATE_HEAD';
    case 'ASM':
      return 'SALES_ASM';
    case 'SO':
      return 'SALES_SO';
    case 'XSR':
    default:
      return 'SALES_ISR';
  }
}

// ─── Pure: reporting-link resolution (two-pass mirror) ────────────────────────

export interface ReportingLink {
  employeeCode: string;
  managerEmployeeCode: string | null;
}

export function resolveReportingLinks(
  employees: Pick<HierarchyEmployee, 'id' | 'reportsToId'>[],
): ReportingLink[] {
  const present = new Set(employees.map((e) => e.id));
  return employees.map((e) => ({
    employeeCode: e.id,
    managerEmployeeCode:
      e.reportsToId && present.has(e.reportsToId) ? e.reportsToId : null,
  }));
}

// ─── Pure: synthetic placeholder phone ────────────────────────────────────────

export const VACANT_PHONE_PREFIX = '__vacant__:';

export function syntheticPlaceholderPhone(employeeCode: string): string {
  return `${VACANT_PHONE_PREFIX}${employeeCode}`;
}

/** The display name a vacant placeholder's login row carries (same as the bulk upload writes). */
export function vacantPlaceholderName(employeeCode: string): string {
  return `(vacant) ${employeeCode}`;
}

/**
 * The ONE notion of a "vacant position": the login row carries the synthetic placeholder phone
 * and is not ACTIVE. This is the state the bulk upload writes for a blank name + blank mobile row,
 * and the state the single-record edit writes when the admin clears both name and phone.
 */
export function isVacantPlaceholderUser(
  user: { phone?: string | null; status?: string | null } | null | undefined,
): boolean {
  return !!user && isSyntheticPlaceholderPhone(user.phone) && user.status !== 'ACTIVE';
}

/**
 * DISPLAY-ONLY: does this person's name say the position is vacant? Covers our own placeholder name
 * ("(vacant) CODE") AND hierarchies uploaded with a literal "Vacant" person (Deoleo staging carries real login rows
 * named "Vacant" / "VACANT" / "Vacant - North"). Used to suppress such a "manager" from name surfaces (Ranks
 * "Reports to", tab labels) — deliberately NOT folded into isVacantPlaceholderUser, which drives upload/phone-reuse
 * state transitions and must keep meaning "the synthetic placeholder login".
 */
export function isVacantDisplayName(name: string | null | undefined): boolean {
  const n = (name ?? '').trim();
  if (!n) return false;
  // "vacant" / "vacancy" as the leading WORD — followed by end, punctuation, "_", or a digit ("VACANT_ASM",
  // "Vacant1", "Vacant - North", "(vacant) SO002"), never by another letter ("Vacanti Rao" is a real name) —
  // or a "Position/Post Vacant" phrase.
  return /^\(?\s*vacan(?:t|cy)(?![a-z])/i.test(n) || /^(?:position|post)[\s_-]+vacan(?:t|cy)(?![a-z])/i.test(n);
}

/** True for the synthetic '__vacant__:<code>' login phone (never a real, dialable number). */
export function isSyntheticPlaceholderPhone(phone: string | null | undefined): boolean {
  return typeof phone === 'string' && phone.startsWith(VACANT_PHONE_PREFIX);
}

/**
 * Vacant logins (owner-approved PLATFORM-WIDE 2026-12-22) — ROUTING: can this login NEVER act as an approver?
 * True when the login is not ACTIVE, has no real phone (blank or the synthetic '__vacant__:' placeholder — sign-in is
 * by phone OTP, so nobody can ever sign in to it), or carries a vacant name ("Vacant", "VACANT_ASM", "(vacant) SO2"
 * — isVacantDisplayName). Every approver-chain walk (firstActiveApproverId, firstActiveInChain, the initial KYC
 * routing, the multi-level climb, the pending panel, notification recipients) treats such a node as a VACANT level and
 * skips upward ("if the number is blank we skip to the senior manager"). Never used for downline scoping.
 *
 * `undefined` / `null` user → false (unknown: the node's own isActive / deletedAt decide). The phone rule applies only
 * when the caller selected `phone` (the key is present), so a partial select never marks a real person vacant.
 */
export function isVacantLogin(
  user: { name?: string | null; phone?: string | null; status?: string | null } | null | undefined,
): boolean {
  if (!user) return false;
  if (user.status != null && user.status !== 'ACTIVE') return true;
  if ('phone' in user) {
    const phone = String(user.phone ?? '').trim();
    if (phone === '' || isSyntheticPlaceholderPhone(phone)) return true;
  }
  return isVacantDisplayName(user.name);
}

/**
 * Upload rule (owner 2026-12-22, revised — "follow the live hierarchy"): a hierarchy row is a VACANT position — the
 * existing placeholder / VACATE treatment — ONLY when it says PLACEHOLDER, has neither a name nor a phone, or its NAME
 * is a vacant name ("Vacant", "VACANT_ASM", "(vacant) SO2"). A named row WITHOUT a phone is a real person: it keeps
 * today's behaviour (ACTIVE login with the synthetic phone, name kept, same User row, no session revoke) — reported as
 * "can't log in or approve until a phone is added", and skipped by the approver walks (isVacantLogin).
 */
export type VacantRowReason = 'PLACEHOLDER' | 'BLANK' | 'VACANT_NAME';
export function vacantRowReason(emp: Pick<HierarchyEmployee, 'status' | 'name' | 'mobile'>): VacantRowReason | null {
  if (emp.status === 'PLACEHOLDER') return 'PLACEHOLDER';
  const name = String(emp.name ?? '').trim();
  const mobile = String(emp.mobile ?? '').trim();
  const realMobile = isSyntheticPlaceholderPhone(mobile) ? '' : mobile;
  if (!name && !realMobile) return 'BLANK';
  if (isVacantDisplayName(name)) return 'VACANT_NAME';
  return null;
}
/**
 * A login phone as it may be SHOWN / exported: the synthetic '__vacant__:<code>' placeholder (a vacant position, or
 * the closed record of a filled one) is not a number anyone can call → '' (never rendered as a phone).
 */
export function displayablePhone(phone: string | null | undefined): string {
  return !phone || isSyntheticPlaceholderPhone(phone) ? '' : phone;
}

/**
 * Name given to the OLD login row when a vacant position is filled by a new person (owner
 * decision 2026-11-24: the new person gets a brand-new login; the old row stays as a closed,
 * INACTIVE record that keeps its history — notifications, tickets, login logs, activity, installs).
 */
export function formerEmployeeName(employeeCode: string): string {
  return `(former) ${employeeCode}`;
}

/**
 * The User fields reset when a person leaves a position (owner decision 2026-11-24): the
 * synthetic phone frees their number, INACTIVE blocks login, and their personal contact /
 * device data (email, avatar, language, FCM token) is cleared. Push subscriptions are deleted
 * separately (a child table). Shared by the single-record edit AND the bulk upload.
 */
export function vacatedUserData(employeeCode: string) {
  return {
    name: vacantPlaceholderName(employeeCode),
    phone: syntheticPlaceholderPhone(employeeCode),
    status: 'INACTIVE' as const,
    email: null,
    avatarUrl: null,
    preferredLanguage: 'en',
    fcmToken: null,
  };
}

// ─── Wired: persist into relational tables ────────────────────────────────────

/** One upload row whose NAME says "Vacant" — saved as a VACANT position (see treatedAsVacant). */
export interface TreatedAsVacantRow {
  employeeCode: string;
  roleCode: string;
  name: string | null;
  /** A phone was in the file but NOT saved (a vacant position has no login phone). */
  phoneIgnored: boolean;
}

/** One upload row of a named person with NO phone — saved as today (ACTIVE), but they can't log in or approve. */
export interface NoPhoneRow {
  employeeCode: string;
  roleCode: string;
  name: string | null;
}

export interface PersistHierarchyResult {
  levelsUpserted: number;
  usersUpserted: number;
  salesUsersUpserted: number;
  reportingLinksSet: number;
  placeholders: number;
  /**
   * Vacant logins (owner 2026-12-22) — rows whose NAME is a vacant name ("Vacant", "VACANT_ASM"), saved as a VACANT
   * position (before, they became ACTIVE logins KYC approvals were routed to and stuck on). Listed so the upload result
   * says so LOUDLY. Plain blank rows / PLACEHOLDER rows are the expected vacant case (`placeholders` only).
   * ABSENT when there are none (the response is then exactly as before).
   */
  treatedAsVacant?: TreatedAsVacantRow[];
  /**
   * Informational (owner 2026-12-22): named people with NO phone — saved exactly as before (ACTIVE login, synthetic
   * phone), but nobody can sign in without a phone, so they can't log in or approve (approvals skip to the next manager
   * up) until a phone is added. ABSENT when there are none.
   */
  noPhone?: NoPhoneRow[];
  /**
   * K3: login User ids of EXISTING employees this upload turned into a vacant PLACEHOLDER (their User row is
   * set INACTIVE). The caller MUST revoke their sessions after the commit (a vacated person's token must stop
   * working, exactly like resign / deactivate). Not part of the HTTP response.
   */
  vacatedUserIds: string[];
  /**
   * ZTMSE: how many zonal admins' reporting line was re-synced to their zone's NSM after the save. Present ONLY
   * when the tenant has the zonal side level turned on (absent for Deoleo / Bajaj → response unchanged).
   */
  zonalReportingResynced?: number;
}

/**
 * The loud upload-result lines (null when there is nothing to say):
 *  - "N positions named Vacant treated as vacant: ASM4 (ASM) — phone not saved, …"
 *  - "N employees have no phone — they can't log in or approve until a phone is added: SO9 Ramesh (SO), …"
 */
export function hierarchyVacantWarning(
  vacant: TreatedAsVacantRow[] | undefined,
  noPhone?: NoPhoneRow[] | undefined,
): string | null {
  const lines: string[] = [];
  if (vacant && vacant.length > 0) {
    lines.push(
      `${vacant.length} position${vacant.length === 1 ? '' : 's'} named Vacant treated as vacant: ` +
        vacant.map((r) => `${r.employeeCode} (${r.roleCode})${r.phoneIgnored ? ' — phone not saved' : ''}`).join(', ') +
        `. KYC approvals for their team go to the next manager up; enter the person's real name to give the position to someone.`,
    );
  }
  if (noPhone && noPhone.length > 0) {
    lines.push(
      `${noPhone.length} employee${noPhone.length === 1 ? ' has' : 's have'} no phone — they can't log in or approve until a phone is added: ` +
        noPhone.map((r) => `${r.employeeCode}${r.name ? ` ${r.name}` : ''} (${r.roleCode})`).join(', ') +
        '. Until then, KYC approvals for their team go to the next manager up.',
    );
  }
  return lines.length > 0 ? lines.join(' ') : null;
}

// ─── Zonal side level (ZTMSE, owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) ─────

/** The zonal level row of a tenant (null when the client has not turned it on). */
export async function loadZonalLevel(
  tx: { salesHierarchyLevel: Pick<Prisma.TransactionClient['salesHierarchyLevel'], 'findMany'> },
  clientId: string,
): Promise<{ id: string; code: string; name: string } | null> {
  const rows = ((await tx.salesHierarchyLevel.findMany({
    where: { clientId, code: { in: [...SIDE_LEVEL_CODES] } },
    select: { id: true, code: true, name: true },
  })) ?? []) as Array<{ id: string; code: string; name: string }>;
  return rows.find((l) => isZonalLevel(l.code)) ?? null;
}

/** The display label of the zonal level ("ZTMSE" at Pladis). */
export function zonalLabelOf(level: { name?: string | null } | null | undefined): string {
  return level?.name?.trim() || ZONAL_DEFAULT_LABEL;
}

/**
 * Re-sync EVERY live zonal admin's reporting line to the nearest NSM above its zone's ZNM (null when it has no
 * usable zone or there is no NSM above). Run in the SAME transaction after every hierarchy save and every zone
 * change, so a re-parented ZNM moves its zonal admins with it. Writes only rows that change. Returns the count.
 */
export async function resyncZonalReporting(tx: Prisma.TransactionClient, clientId: string): Promise<number> {
  const rows = ((await tx.salesUser.findMany({
    where: { clientId },
    select: {
      id: true,
      reportingToId: true,
      isActive: true,
      deletedAt: true,
      zoneZnmId: true,
      hierarchyLevel: { select: { code: true } },
    },
  })) ?? []) as Array<{
    id: string;
    reportingToId: string | null;
    isActive: boolean;
    deletedAt: Date | null;
    zoneZnmId: string | null;
    hierarchyLevel: { code: string } | null;
  }>;
  const levelOf = new Map(rows.map((r) => [r.id, r.hierarchyLevel?.code ?? null]));
  const lv = (id: string) => levelOf.get(id) ?? null;
  let changed = 0;
  for (const r of rows) {
    if (r.deletedAt != null || !isZonalLevel(lv(r.id))) continue;
    const znmOk = !!r.zoneZnmId && String(lv(r.zoneZnmId) ?? '').trim().toUpperCase() === 'ZNM';
    const target = znmOk ? zonalReportingTargetId(r.zoneZnmId, rows, lv) : null;
    if ((r.reportingToId ?? null) !== target) {
      await tx.salesUser.update({ where: { id: r.id }, data: { reportingToId: target } });
      changed++;
    }
  }
  return changed;
}

/**
 * Upload rules when the tenant has the zonal level (never reached by a tenant without it):
 *  - a position never changes between the chain and the zonal side level through an upload (both directions,
 *    removed positions included) — the download→upload round trip can never turn a ZTMSE into an XSR;
 *  - nobody reports to a zonal admin;
 *  - a zonal admin reports to an NSM (a row of the upload or an existing NSM of this tenant), or to nobody (the save
 *    then re-syncs it);
 *  - PANEL ONLY: a ZONAL row may only carry an EXISTING, live zonal admin through UNCHANGED (same name, mobile,
 *    vacancy and reports-to) — the raw PUT never creates, revives or edits one (the zonal panel / edit dialog does:
 *    login role, zone, audit). A chain row reusing a REMOVED zonal admin's ID is refused (use a new ID).
 */
async function assertZonalUploadRules(
  tx: Prisma.TransactionClient,
  clientId: string,
  employees: HierarchyEmployee[],
  zonalLevel: { id: string; name: string },
): Promise<void> {
  const label = zonalLabelOf(zonalLevel);
  const rows = employees.filter((e) => e != null && typeof e === 'object');
  const roleOf = new Map(rows.map((e) => [String(e.id ?? '').trim(), String(e.roleCode ?? '').trim().toUpperCase()]));
  const mgrCodes = [...new Set(rows.map((e) => (e.reportsToId ? String(e.reportsToId).trim() : '')).filter(Boolean))];
  const codes = [...new Set([...roleOf.keys(), ...mgrCodes])];
  const existing = ((await tx.salesUser.findMany({
    where: { clientId, OR: [{ employeeCode: { in: codes } }, { hierarchyLevelId: zonalLevel.id }] },
    select: {
      employeeCode: true,
      deletedAt: true,
      hierarchyLevel: { select: { code: true } },
      user: { select: { name: true, phone: true, status: true } },
      reportingTo: { select: { employeeCode: true } },
    },
  })) ?? []) as Array<{
    employeeCode: string;
    deletedAt?: Date | null;
    hierarchyLevel: { code: string } | null;
    user?: { name: string | null; phone: string | null; status: string | null } | null;
    reportingTo?: { employeeCode: string } | null;
  }>;
  const existingByCode = new Map(existing.map((s) => [s.employeeCode, s]));
  const existingLevel = new Map(existing.map((s) => [s.employeeCode, s.hierarchyLevel?.code ?? null]));
  const existingLive = new Set(existing.filter((s) => s.deletedAt == null).map((s) => s.employeeCode));

  const problems: string[] = [];
  const changedZonal = new Set<string>();
  for (const [code, role] of roleOf) {
    if (!existingLevel.has(code)) continue;
    const wasSide = isSideLevel(existingLevel.get(code));
    if (wasSide && !isSideLevel(role)) {
      problems.push(
        existingLive.has(code)
          ? `${code} is a ${label} — manage ${label}s in the ${label} panel on this page, not in the chain file`
          : `${code} belonged to a removed ${label} — use a new ID`,
      );
    } else if (!wasSide && isSideLevel(role)) {
      problems.push(`${code} is in the reporting chain and cannot be turned into a ${label} by upload`);
    }
  }
  for (const [code, role] of roleOf) {
    if (!isZonalLevel(role)) continue;
    const isLiveZonal = isZonalLevel(existingLevel.get(code)) && existingLive.has(code);
    if (!isLiveZonal && !(existingLevel.has(code) && !isSideLevel(existingLevel.get(code)))) {
      problems.push(
        `${code}: add a ${label} from the ${label} panel. A removed ${label} can't be brought back by upload — add them as a new ${label} with a new ID`,
      );
    }
    if (isLiveZonal && zonalRowChanged(rows.find((e) => String(e.id ?? '').trim() === code), existingByCode.get(code))) {
      changedZonal.add(code);
      problems.push(`${code}: change a ${label} on the ${label} panel`);
    }
  }
  const isZonalCode = (code: string) =>
    roleOf.has(code) ? isZonalLevel(roleOf.get(code)) : isZonalLevel(existingLevel.get(code));
  for (const e of rows) {
    const code = String(e.id ?? '').trim();
    const mgr = e.reportsToId ? String(e.reportsToId).trim() : '';
    if (!mgr) continue;
    if (isZonalCode(mgr)) {
      problems.push(`${code} cannot report to ${mgr}: a ${label} is a side position and nobody reports to them`);
    } else if (
      !changedZonal.has(code) &&
      isZonalLevel(roleOf.get(code)) &&
      (roleOf.get(mgr) ?? String(existingLevel.get(mgr) ?? '').trim().toUpperCase()) !== NSM_LEVEL_CODE
    ) {
      problems.push(`${label} ${code} can only report to an NSM (or nobody) — it reports to ${mgr}`);
    }
  }
  if (problems.length > 0) {
    throw new BadRequestException(`Upload rejected — ${problems.join('; ')}.`);
  }
}

/** True when a file row would change a live zonal admin (name, mobile, vacancy or reports-to). */
function zonalRowChanged(
  row: HierarchyEmployee | undefined,
  db: { user?: { name: string | null; phone: string | null; status: string | null } | null; reportingTo?: { employeeCode: string } | null } | undefined,
): boolean {
  if (!row || !db) return false;
  const norm = (v: unknown) => {
    const t = v == null ? '' : String(v).trim();
    return t === '' ? null : t;
  };
  const dbVacant = isVacantPlaceholderUser(db.user ?? null);
  const fileName = norm(row.name);
  const fileMobile = norm(row.mobile);
  const fileVacant = vacantRowReason(row) !== null;
  if (fileVacant !== dbVacant) return true;
  if (!dbVacant && (fileName !== norm(db.user?.name) || fileMobile !== norm(db.user?.phone))) return true;
  return norm(row.reportsToId) !== norm(db.reportingTo?.employeeCode);
}

/**
 * Persist the hierarchy into the relational tree for one tenant, in a single
 * transaction. Idempotent: re-running with the same input converges.
 *
 * `tx` is the Prisma transaction client supplied by `prisma.$transaction(...)`.
 */
export async function persistHierarchy(
  clientId: string,
  employees: HierarchyEmployee[],
  config: TenantHierarchyLevel[],
  tx: Prisma.TransactionClient,
): Promise<PersistHierarchyResult> {
  const levelRows = buildLevelRows(config, clientId);

  // ── 0. Validate phone ↔ employeeCode uniqueness BEFORE any write ──────────
  // A phone number is a person's login, so it must map to exactly ONE employee per
  // tenant. SalesUser.userId is @unique and User is keyed on (clientId, phone); if a
  // phone in the upload already belongs to a different employee code (or a non-sales
  // account), the salesUser.upsert below explodes with a P2002 on `userId` — surfacing
  // as a raw 500 that also rolls back the snapshot ("0 after refresh"). Reject those
  // conflicts up-front with a clean, actionable 400 instead. Resolve each employee's
  // REAL phone here (blank/empty = no phone → a unique synthetic placeholder is used in
  // the loop, never a shared empty string that would collapse many users into one).
  // employeeCode is the stable business key and is uniquely constrained as
  // (clientId, employeeCode). A blank id would upsert SalesUser with employeeCode='' and a
  // synthetic phone '__vacant__:undefined'; two such rows collide → P2002 on employeeCode
  // (the SAME 500/"0 after refresh" symptom this guard targets, just a different column).
  // A duplicate id would upsert the same code twice, orphaning the first user. The chain
  // parser already enforces this, but the PUT body is raw/untrusted, so re-assert it here.
  const realPhoneByCode = new Map<string, string>();
  const seenCodes = new Set<string>();
  for (const emp of employees) {
    if (emp == null || typeof emp !== 'object') continue;
    const code = String(emp.id ?? '').trim();
    if (!code) {
      throw new BadRequestException('Every employee must have a non-blank Employee ID.');
    }
    if (seenCodes.has(code)) {
      throw new BadRequestException(
        `Employee ID "${code}" appears more than once in the upload. Each Employee ID must be unique.`,
      );
    }
    seenCodes.add(code);
    const raw = String(emp.mobile ?? '').trim();
    // A vacant-NAMED row's phone is never saved (it becomes a vacant position), so it reserves / conflicts with
    // nothing. A PLACEHOLDER row with a phone keeps its existing behaviour (the phone is stored on the INACTIVE row).
    // A synthetic '__vacant__:' value (a pre-fix "Download Current") is not a phone.
    if (raw !== '' && !isSyntheticPlaceholderPhone(raw) && vacantRowReason(emp) !== 'VACANT_NAME') realPhoneByCode.set(code, raw);
  }

  // (a) Within-file: the same phone handed to two different employee codes.
  const codesByPhone = new Map<string, string[]>();
  for (const [code, phone] of realPhoneByCode) {
    const arr = codesByPhone.get(phone) ?? [];
    arr.push(code);
    codesByPhone.set(phone, arr);
  }
  const dupInFile = [...codesByPhone.entries()].filter(([, codes]) => codes.length > 1);
  if (dupInFile.length > 0) {
    const detail = dupInFile
      .map(([phone, codes]) => `phone ${phone} → ${codes.join(', ')}`)
      .join('; ');
    throw new BadRequestException(
      `The same phone number is assigned to more than one employee (${detail}). ` +
        `Each phone may belong to only one employee.`,
    );
  }

  // (b) Against the DB: a phone already used by a DIFFERENT employee code, or by a
  // non-sales account (admin/partner). employeeCode is the stable key — an upload may
  // only update the SAME code's existing user, never re-point another user's phone.
  // Re-uploading the same (code, phone) is fine: the existing owner code equals the
  // upload code, so it is not flagged.
  const phones = [...realPhoneByCode.values()];
  if (phones.length > 0) {
    const existingUsers = await tx.user.findMany({
      // Only an ACTIVE user reserves a phone (deactivate-frees-phone feature). An INACTIVE
      // user's freed number must no longer block a hierarchy upload.
      where: { clientId, phone: { in: phones }, status: 'ACTIVE' },
      select: { phone: true, salesUser: { select: { employeeCode: true } } },
    });
    const conflicts: string[] = [];
    for (const u of existingUsers) {
      const uploadCode = codesByPhone.get(u.phone)?.[0]; // unique by (a) above
      const ownerCode = u.salesUser?.employeeCode ?? null;
      if (ownerCode !== uploadCode) {
        conflicts.push(
          ownerCode
            ? `phone ${u.phone} already belongs to employee ${ownerCode}`
            : `phone ${u.phone} is already used by another account`,
        );
      }
    }
    if (conflicts.length > 0) {
      throw new BadRequestException(
        `Upload rejected — ${conflicts.join('; ')}. ` +
          `A phone number can belong to only one employee; remove or correct it and re-upload.`,
      );
    }
  }

  // ── 0c. Zonal side level (ZTMSE) ─────────────────────────────────────────
  // Read the tenant's side level (if turned on). A ZONAL row needs it (clean 400, never a silent skip); the
  // upload rules run only when it exists — a tenant without it (Deoleo, Bajaj) takes exactly the old path.
  const zonalLevel = await loadZonalLevel(tx, clientId);
  const zonalCodesInFile = employees
    .filter((e) => e != null && typeof e === 'object' && isZonalLevel(String(e.roleCode ?? '')))
    .map((e) => String(e.id ?? '').trim());
  if (zonalCodesInFile.length > 0 && !zonalLevel) {
    throw new BadRequestException(
      `Upload rejected — ${zonalCodesInFile.join(', ')} ${zonalCodesInFile.length === 1 ? 'has' : 'have'} the zonal admin level, ` +
        `but the zonal admin level is not turned on for this client. Turn it on on the Employee hierarchy page first.`,
    );
  }
  if (zonalLevel) await assertZonalUploadRules(tx, clientId, employees, zonalLevel);

  // ── 1. Levels ────────────────────────────────────────────────────────────
  // The level upsert below re-assigns each code to its config `level`. SalesHierarchyLevel has a
  // SECOND unique on (clientId, level), so if the tenant already has rows with a DIFFERENT
  // code→level arrangement, upserting a code to its target level collides with whatever code
  // currently holds that level (P2002 → the whole tx rolls back → snapshot lost → "0 after
  // refresh"). Free the positive target space first: shift every row that is still at a positive
  // level far negative (a large constant > any real level; config levels are a fixed 1..6 set), so
  // levels 1..N are all free before the upsert. Scoped to `level >= 0` so a row already parked
  // negative by a previous upload (an orphan code no longer in the config) is NOT shifted again —
  // the offset never accumulates across repeated uploads. UPDATE-only (never delete), so
  // SalesUser.hierarchyLevelId FKs stay valid.
  // SIDE levels (ZONAL, level 50) are never parked: they are not part of the config ladder, so parking would
  // leave them negative for good. Their level number can never collide with the 1..6 ladder.
  await tx.salesHierarchyLevel.updateMany({
    where: { clientId, level: { gte: 0 }, code: { notIn: [...SIDE_LEVEL_CODES] } },
    data: { level: { decrement: 1_000_000 } },
  });

  const levelIdByCode = new Map<string, string>();
  if (zonalLevel) levelIdByCode.set(ZONAL_LEVEL_CODE, zonalLevel.id);
  for (const lr of levelRows) {
    const level = await tx.salesHierarchyLevel.upsert({
      where: { clientId_code: { clientId, code: lr.code } },
      update: { name: lr.name, level: lr.level },
      create: { clientId, code: lr.code, name: lr.name, level: lr.level },
    });
    levelIdByCode.set(lr.code.toUpperCase(), level.id);
  }

  // ── 2. Users + SalesUsers (first pass, no reporting links yet) ────────────
  let usersUpserted = 0;
  let salesUsersUpserted = 0;
  let placeholders = 0;
  const treatedAsVacant: TreatedAsVacantRow[] = [];
  const noPhone: NoPhoneRow[] = [];
  const vacatedUserIds: string[] = [];
  const salesUserIdByCode = new Map<string, string>();

  for (const emp of employees) {
    // Defensive: the PUT route accepts the raw request body (no DTO transform), so coerce the role
    // code safely and skip null / non-object / missing-roleCode elements instead of crashing on
    // `undefined.trim()`. (Service-layer guard already rejects non-object elements with a 400.)
    if (emp == null || typeof emp !== 'object') continue;
    const roleCode = String(emp.roleCode ?? '').trim().toUpperCase();
    const levelId = levelIdByCode.get(roleCode);
    if (!levelId) {
      // Role not in tenant config (or missing) — skip rather than crash.
      continue;
    }

    // Treat a blank/empty mobile as MISSING (not as the literal ''): an empty string would
    // make every phone-less employee collapse to one User(clientId, '') and trip the
    // SalesUser.userId unique. Use the validated real phone, else a per-code synthetic.
    // Vacant logins (owner 2026-12-22, revised): a row is a VACANT position only when it says PLACEHOLDER, has neither a
    // name nor a phone, or its NAME is a vacant name — the SAME placeholder / VACATE treatment below, no new state. A
    // vacant-named row's phone is dropped (synthetic placeholder phone); a synthetic phone in the file is not a phone. A
    // NAMED row with no phone stays exactly as before (ACTIVE, synthetic phone, same User) and is reported (noPhone).
    const reason = vacantRowReason(emp);
    const isPlaceholder = reason !== null;
    const fileMobile = String(emp.mobile ?? '').trim();
    const realMobile = reason === 'VACANT_NAME' || isSyntheticPlaceholderPhone(fileMobile) ? '' : fileMobile;
    if (isPlaceholder) placeholders++;
    const fileName = String(emp.name ?? '').trim();
    if (reason === 'VACANT_NAME') {
      treatedAsVacant.push({
        employeeCode: emp.id,
        roleCode,
        name: fileName || null,
        phoneIgnored: fileMobile !== '' && !isSyntheticPlaceholderPhone(fileMobile),
      });
    } else if (!isPlaceholder && realMobile === '') {
      noPhone.push({ employeeCode: emp.id, roleCode, name: fileName || null });
    }

    const phone = realMobile !== '' ? realMobile : syntheticPlaceholderPhone(emp.id);
    // A vacant position never carries a "Vacant…" person name — it gets the standard placeholder name.
    const name = isPlaceholder && (fileName === '' || isVacantDisplayName(fileName))
      ? vacantPlaceholderName(emp.id)
      : emp.name ?? vacantPlaceholderName(emp.id);    const userRole = mapRoleCodeToUserRole(emp.roleCode);
    const userStatus = isPlaceholder ? 'INACTIVE' : 'ACTIVE';

    // Resolve the employee's EXISTING canonical User by the stable business key
    // (clientId, employeeCode). If this employee already has a SalesUser, UPDATE that same
    // User row in place — so a phone correction moves the phone on the SAME row and frees the
    // old number, instead of a phone-keyed upsert CREATING a fresh User and orphaning the old
    // one (its old phone stays reserved in the (clientId, phone) unique, invisible in the UI).
    // The pre-persist guard (§0b) already rejected any upload whose phone belongs to a
    // DIFFERENT code or a non-sales account, so this in-place update never steals a phone.
    // Brand-new employees (no existing SalesUser) keep the phone-keyed upsert, which also
    // correctly reclaims a pre-existing user that happens to already hold that phone.
    const existingSU = await tx.salesUser.findUnique({
      where: { clientId_employeeCode: { clientId, employeeCode: emp.id } },
      select: { userId: true, user: { select: { phone: true, status: true } } },
    });
    // Brand-new employee (no SalesUser yet): resolve the ACTIVE holder of this phone, if any,
    // and reclaim it in place; otherwise create a fresh User. Phone uniqueness is now the PARTIAL
    // index (WHERE status='ACTIVE'), so the old `clientId_phone` compound upsert no longer exists —
    // and multiple INACTIVE rows may share a phone, so there is no single row to upsert against.
    // §0b already rejected any upload whose phone belongs to a DIFFERENT code or a non-sales
    // account, so an ACTIVE holder here would be a residual edge; reclaiming it (rather than a
    // create that would P2002 on the partial index) keeps the upload robust. A freed INACTIVE
    // number simply creates a fresh row (the stale INACTIVE row no longer reserves the phone).
    let user: { id: string };
    const wasVacant = !!existingSU && isVacantPlaceholderUser(existingSU.user);
    if (existingSU && !isPlaceholder && wasVacant) {
      // FILL a vacant position (owner decision 2026-11-24): the new person gets a BRAND-NEW login.
      // The old row stays as a closed INACTIVE record (renamed "(former) <code>") that keeps its own
      // history; the position (SalesUser) is re-pointed below, keeping code / level / reporting /
      // outlet assignments. §0b already rejected a phone held by another ACTIVE account. The old
      // login is signed out again after the commit (belt-and-braces; it is already INACTIVE).
      await tx.user.update({
        where: { id: existingSU.userId },
        data: { name: formerEmployeeName(emp.id) },
      });
      vacatedUserIds.push(existingSU.userId);
      user = await tx.user.create({
        data: { clientId, phone, name, role: userRole, status: 'ACTIVE' },
      });
    } else if (existingSU) {
      if (isPlaceholder && !wasVacant) {
        // VACATE: an existing person re-uploaded as a vacant placeholder. Their contact / device
        // data is cleared and push subscriptions removed (no push may reach a departed person);
        // K3: their sessions are revoked after commit.
        vacatedUserIds.push(existingSU.userId);
        await tx.pushSubscription.deleteMany({ where: { userId: existingSU.userId } });
      }
      user = await tx.user.update({
        where: { id: existingSU.userId },
        data:
          isPlaceholder && realMobile === ''
            ? { ...vacatedUserData(emp.id), name, role: userRole }
            : { phone, name, role: userRole, status: userStatus },
      });
    } else {
      const activeHolder = await tx.user.findFirst({
        where: { clientId, phone, status: 'ACTIVE' },
        select: { id: true },
      });
      user = activeHolder
        ? await tx.user.update({
            where: { id: activeHolder.id },
            data: { name, role: userRole, status: userStatus },
          })
        : await tx.user.create({
            data: { clientId, phone, name, role: userRole, status: userStatus },
          });
    }
    usersUpserted++;

    const salesUser = await tx.salesUser.upsert({
      where: { clientId_employeeCode: { clientId, employeeCode: emp.id } },
      update: {
        userId: user.id,
        hierarchyLevelId: levelId,
        isActive: !isPlaceholder,
        deletedAt: null,
      },
      create: {
        clientId,
        employeeCode: emp.id,
        userId: user.id,
        hierarchyLevelId: levelId,
        isActive: !isPlaceholder,
      },
    });
    salesUsersUpserted++;
    salesUserIdByCode.set(emp.id, salesUser.id);
  }

  // ── 3. Second pass: reporting links ──────────────────────────────────────
  let reportingLinksSet = 0;
  const links = resolveReportingLinks(
    employees.filter((e) => salesUserIdByCode.has(e.id)),
  );
  for (const link of links) {
    const selfId = salesUserIdByCode.get(link.employeeCode);
    if (!selfId) continue;
    const managerId = link.managerEmployeeCode
      ? salesUserIdByCode.get(link.managerEmployeeCode) ?? null
      : null;
    await tx.salesUser.update({
      where: { id: selfId },
      data: { reportingToId: managerId },
    });
    if (managerId) reportingLinksSet++;
  }

  // ── 4. Zonal admins follow their zone (same tx) ──────────────────────────
  const zonalReportingResynced = zonalLevel ? await resyncZonalReporting(tx, clientId) : undefined;

  return {
    levelsUpserted: levelRows.length,
    usersUpserted,
    salesUsersUpserted,
    reportingLinksSet,
    placeholders,
    // Present ONLY when the upload had such rows (absent → the response is exactly as before).
    ...(treatedAsVacant.length > 0 ? { treatedAsVacant } : {}),
    ...(noPhone.length > 0 ? { noPhone } : {}),
    vacatedUserIds,
    ...(zonalReportingResynced !== undefined ? { zonalReportingResynced } : {}),
  };
}
