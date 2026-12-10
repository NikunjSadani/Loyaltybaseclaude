/**
 * Scratch cards — "Login history" (owner decision 2026-12-09). PURE rules: the IST month window, the per-user
 * bucketing of active days, the row shape, filters, sort, paging and the Excel rows. TENANT-SCOPED by the caller
 * (login-history.service.ts reads only the JWT tenant's users).
 *
 * Data (no new tables):
 *  - Sign-ins = `User.loginCount`, last sign-in = `User.lastLoginAt` — both bumped on every OTP sign-in
 *    (api/src/auth/auth.service.ts verifyOtp). A token refresh (staying signed in) is NOT a sign-in.
 *  - An active day = one `UserActivityDay` row (the user made ≥1 authenticated request that IST day).
 *    `activityDate` is stored as the IST calendar day with no time, so its ISO `YYYY-MM` / `YYYY-MM-DD` IS the IST
 *    month / day — the SAME rule as the loyalty Session Report (api/src/reports/reports.service.ts `sessionReport`).
 *    That method keeps its window + bucketing inline (not exported), so the rule is re-implemented here rather than
 *    changing shared code. The counting runs IN SQL (login-history.service.ts — `to_char("activityDate",'YYYY-MM')`
 *    + `count(*) FILTER (…)`, GROUP BY user + month), so Node only sees ≤ 6 small rows per person.
 *  - Active-day tracking began on ACTIVITY_TRACKING_START (migration 20260630120000_add_user_activity_day).
 *  - `LoginLog` is NOT used (nothing writes it).
 */
import { istDateKey, istDateTimeCell, istMonthKey } from '../../common/ist-date';
import { rungDisplayLabel } from '../../common/hierarchy-labels';
import { isSyntheticPlaceholderPhone, mapRoleCodeToUserRole } from '../../admin-core/hierarchy-persistence';
import { maskMobile } from '../redeem/redeem.rules';
import { SCRATCH_HO_ROLES, SCRATCH_MIS_ROLES, SCRATCH_SALES_ROLES, SCRATCH_ZONAL_ROLES } from '../scratch.types';
import { isSideLevel, ZONAL_DEFAULT_LABEL, ZONAL_LEVEL_CODE } from '../../sales/zonal';

/** The brand's people who use scratch cards: every sales rung, the zonal admins (ZTMSE), head office and MIS. */
export const LOGIN_HISTORY_USER_ROLES = [...SCRATCH_SALES_ROLES, ...SCRATCH_ZONAL_ROLES, ...SCRATCH_HO_ROLES, ...SCRATCH_MIS_ROLES] as const;

/**
 * The zonal admin (ZTMSE, owner 2026-12-10) is ONE role/level option, labelled with the client's name for the level,
 * ranked right AFTER the whole ladder (rungs rank 60 − level, i.e. 54…59) and before "level unknown" (100) — a side
 * position, never in the middle of the ladder.
 */
export const ZONAL_ROLE_KEY = `LEVEL:${ZONAL_LEVEL_CODE}`;
export const ZONAL_ROLE_RANK = 90;
export const LOGIN_HISTORY_MONTHS = 6;
export const NOT_ACTIVE_DAYS = 30;
export const LOGIN_HISTORY_DEFAULT_PAGE_SIZE = 50;
export const LOGIN_HISTORY_MAX_PAGE_SIZE = 200;

export const LOGIN_HISTORY_ROLE_MESSAGE = 'Login history is for head office and Gifsy only.';
export const NEVER_SIGNED_IN_TEXT = 'Never signed in';
/** Active-day tracking start (migration 20260630120000_add_user_activity_day). */
export const ACTIVITY_TRACKING_START = '2026-06-30';
export const ACTIVITY_TRACKING_NOTE = 'Active days are counted from 30 Jun 2026, when tracking started.';
/** The mobile search matches at most what the screen shows (the last 4 digits) — never a longer, probe-able number. */
export const MOBILE_SEARCH_MAX_DIGITS = 4;
export const LOGIN_HISTORY_EXPLANATION =
  'Sign-ins count each time the person signed in with an OTP (staying signed in is not a new sign-in). ' +
  'An active day is a day the person used the app.';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface LoginMonth {
  /** IST month key `YYYY-MM`. */
  ym: string;
  /** "Dec 2026". */
  label: string;
}

/** The last `n` IST months, NEWEST first (index 0 = this month, 1 = last month …). Pure. */
export function istMonthsBack(now: Date, n = LOGIN_HISTORY_MONTHS): LoginMonth[] {
  const [y, m] = istMonthKey(now).split('-').map(Number); // m is 1-based
  const out: LoginMonth[] = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    out.push({ ym, label: `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}` });
  }
  return out;
}

/** The first activityDate to read: 1st of the oldest month (activityDate is a date — UTC midnight of the IST day). */
export function windowStartOf(months: LoginMonth[]): Date {
  return new Date(`${months[months.length - 1].ym}-01T00:00:00.000Z`);
}

/** IST day key of the first day of the "last 30 days" (today counts as one of them). Pure. */
export function notActiveCutoffKey(now: Date, days = NOT_ACTIVE_DAYS): string {
  return istDateKey(new Date(now.getTime() - (days - 1) * 86_400_000));
}

export interface ActivityTally {
  /** ym → active days. */
  byMonth: Map<string, number>;
  /** Active days on or after the 30-day cutoff. */
  recent: number;
}

/** One row of the SQL aggregate: a user's active days in one IST month, and how many of them fall in the last 30 days. */
export interface ActivityAggregate {
  userId: string;
  ym: string;
  days: number | bigint;
  recent: number | bigint;
}

/** Fold the SQL aggregate into per-user tallies. Pure. */
export function tallyAggregates(rows: ActivityAggregate[]): Map<string, ActivityTally> {
  const out = new Map<string, ActivityTally>();
  for (const a of rows) {
    let t = out.get(a.userId);
    if (!t) {
      t = { byMonth: new Map(), recent: 0 };
      out.set(a.userId, t);
    }
    t.byMonth.set(a.ym, (t.byMonth.get(a.ym) ?? 0) + Number(a.days));
    t.recent += Number(a.recent);
  }
  return out;
}

export type LoginStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'PENDING_VERIFICATION' | 'REMOVED' | 'VACANT' | 'LEFT';
/** People who have gone (removed, or left their position) — hidden unless "Hide removed / left people" is turned off. */
export const GONE_STATUSES: readonly LoginStatus[] = ['REMOVED', 'VACANT', 'LEFT'];
export const LOGIN_STATUS_LABEL: Record<LoginStatus, string> = {
  ACTIVE: 'Active',
  INACTIVE: 'Inactive',
  SUSPENDED: 'Suspended',
  PENDING_VERIFICATION: 'Not activated yet',
  REMOVED: 'Removed',
  VACANT: 'Left (position now vacant)',
  LEFT: 'Left',
};

/** Fallback rung text for a sales login with no hierarchy row (should not happen; never blank). */
const SALES_ROLE_FALLBACK: Record<string, string> = {
  SALES_HO: 'Sales HO',
  SALES_STATE_HEAD: 'State head',
  SALES_ASM: 'ASM',
  SALES_SO: 'SO',
  SALES_ISR: 'ISR',
};

export interface UserIn {
  id: string;
  name: string | null;
  phone: string | null;
  role: string;
  status: string;
  deletedAt: Date | null;
  lastLoginAt: Date | null;
  loginCount: number;
  salesUser: { employeeCode: string; deletedAt: Date | null; hierarchyLevel: { code: string; level: number; clientId?: string; name?: string | null } | null } | null;
  /**
   * For a sales login with NO hierarchy row (the old login of a position since filled by someone new — the position
   * was re-pointed): the rung + code it held, resolved by the service (`resolveFormerRungs`), so its role key/label is
   * the SAME as the live holders' (one "ISR" filter option, never two).
   */
  former?: { employeeCode: string | null; level: { code: string; level: number } | null } | null;
}

export interface LoginHistoryRow {
  userId: string;
  name: string;
  /** The person's employee / ERP code from the hierarchy (sales people); null for head office / MIS. */
  employeeId: string | null;
  /** Filter key: `ROLE:CLIENT_ADMIN`, `ROLE:MIS_USER`, `LEVEL:<code>` (a sales rung) or `ROLE:SALES_*` (no rung). */
  roleKey: string;
  roleLabel: string;
  mobileMasked: string;
  status: LoginStatus;
  statusLabel: string;
  /** ISO instant, or null = never signed in. */
  lastSignInAt: string | null;
  signIns: number;
  neverSignedIn: boolean;
  /** Active days per month, aligned with `months` (newest first: [this month, last month, …]). */
  activeDays: number[];
  /** Active days in the last 30 days (today included). */
  activeLast30: number;
  /** Sort helper for the role column (head office, MIS, then rungs top → bottom). */
  roleRank: number;
}

export interface RoleOption {
  key: string;
  label: string;
  rank: number;
}

/** True when the row has any sign-in or activity to show. */
function hasHistory(u: UserIn, t: ActivityTally | undefined): boolean {
  return u.lastLoginAt != null || u.loginCount > 0 || (t?.byMonth.size ?? 0) > 0;
}

const FORMER_NAME = /^\(former\)\s+(.+)$/;
/** "(former) E12" → "E12" (the name the hierarchy upload gives the old login of a filled position). Pure. */
export function formerCodeOf(name: string | null | undefined): string | null {
  const m = FORMER_NAME.exec((name ?? '').trim());
  return m ? m[1].trim() : null;
}

/**
 * For every sales login without a hierarchy row: its rung, so it files under the same role key as live holders.
 * 1) "(former) <code>" → the position with that employee code (its rung today); 2) else the tenant rung whose code maps
 * to the login's role (`mapRoleCodeToUserRole`) when exactly ONE does; 3) else none (role fallback label). Pure.
 */
export function resolveFormerRungs(
  users: UserIn[],
  positions: Map<string, { code: string; level: number }>,
  levels: { code: string; level: number }[],
): void {
  // Rungs that LIVE logins of each role actually hold (for a role that maps to several rungs, e.g. ISR + TSI → SALES_ISR).
  const liveRungs = new Map<string, Map<string, { code: string; level: number }>>();
  for (const u of users) {
    const l = u.salesUser?.hierarchyLevel;
    if (!l || u.salesUser?.deletedAt) continue;
    const m = liveRungs.get(u.role) ?? new Map<string, { code: string; level: number }>();
    m.set(l.code, { code: l.code, level: l.level });
    liveRungs.set(u.role, m);
  }
  for (const u of users) {
    if (u.salesUser || !u.role.startsWith('SALES_')) continue;
    const code = formerCodeOf(u.name);
    let level = code ? (positions.get(code) ?? null) : null;
    if (!level) {
      const hits = levels.filter((l) => mapRoleCodeToUserRole(l.code) === u.role);
      if (hits.length === 1) level = hits[0];
      else {
        // Several (or no) rungs map to the role: use the one rung live people of that role hold, if exactly one.
        const live = [...(liveRungs.get(u.role)?.values() ?? [])].filter((l) => !hits.length || hits.some((h) => h.code === l.code));
        level = live.length === 1 ? live[0] : null;
      }
    }
    u.former = { employeeCode: code, level };
  }
}

/**
 * One row per user. A position record that is not a person — synthetic placeholder phone, not active, no sign-in
 * history (a vacant position, or the empty old record of one since filled) — is left out and COUNTED (`hiddenVacant`,
 * said on screen). With history it is kept: "Left (position now vacant)" while the position is still vacant (it still
 * holds the hierarchy row), "Left" once someone new holds the position (the row was re-pointed away). Pure.
 */
export function buildRows(
  clientId: string,
  users: UserIn[],
  tallies: Map<string, ActivityTally>,
  months: LoginMonth[],
  /** The tenant's name for the zonal side level (e.g. "ZTMSE") — for a zonal login whose position row is gone. */
  opts: { zonalLabel?: string | null } = {},
): { rows: LoginHistoryRow[]; hiddenVacant: number } {
  const rows: LoginHistoryRow[] = [];
  let hiddenVacant = 0;
  for (const u of users) {
    const t = tallies.get(u.id);
    const placeholder = isSyntheticPlaceholderPhone(u.phone) && u.status !== 'ACTIVE';
    if (placeholder && !hasHistory(u, t)) {
      hiddenVacant += 1;
      continue;
    }
    const su = u.salesUser;
    // A rung from another tenant is never shown (defensive — the hierarchy is tenant-scoped).
    const own = su?.hierarchyLevel && (su.hierarchyLevel.clientId == null || su.hierarchyLevel.clientId === clientId) ? su.hierarchyLevel : null;
    const level = own ?? (su ? null : (u.former?.level ?? null));
    let roleKey: string;
    let roleLabel: string;
    let roleRank: number;
    if (u.role === 'CLIENT_ADMIN') {
      [roleKey, roleLabel, roleRank] = ['ROLE:CLIENT_ADMIN', 'Head office', 0];
    } else if (u.role === 'MIS_USER') {
      [roleKey, roleLabel, roleRank] = ['ROLE:MIS_USER', 'MIS', 1];
    } else if (u.role === 'ZONAL_ADMIN' || (level && isSideLevel(level.code))) {
      // The zonal admin (ZTMSE): one option, the client's label, after the whole ladder (see ZONAL_ROLE_RANK).
      const ownName = own && isSideLevel(own.code) ? own.name?.trim() : '';
      [roleKey, roleLabel, roleRank] = [ZONAL_ROLE_KEY, ownName || opts.zonalLabel?.trim() || ZONAL_DEFAULT_LABEL, ZONAL_ROLE_RANK];
    } else if (level) {
      [roleKey, roleLabel, roleRank] = [`LEVEL:${level.code}`, rungDisplayLabel(clientId, level.code), 60 - level.level]; // level 1 = bottom rung (ISR) → top rung first
    } else {
      // Rung unknown: a distinct label so it can never read the same as a rung option ("ISR" vs "ISR (level unknown)").
      [roleKey, roleLabel, roleRank] = [`ROLE:${u.role}`, `${SALES_ROLE_FALLBACK[u.role] ?? u.role} (level unknown)`, 100];
    }
    const removed = u.deletedAt != null || su?.deletedAt != null;
    const leftFilled = !su && u.status !== 'ACTIVE' && (placeholder || formerCodeOf(u.name) != null);
    const status: LoginStatus = removed
      ? 'REMOVED'
      : placeholder && su
        ? 'VACANT'
        : leftFilled
          ? 'LEFT'
          : (['ACTIVE', 'INACTIVE', 'SUSPENDED', 'PENDING_VERIFICATION'] as const).includes(u.status as never)
            ? (u.status as LoginStatus)
            : 'INACTIVE';
    const phone = u.phone && !isSyntheticPlaceholderPhone(u.phone) ? u.phone : null;
    rows.push({
      userId: u.id,
      name: (u.name ?? '').trim() || 'No name',
      employeeId: su?.employeeCode?.trim() || u.former?.employeeCode || null,
      roleKey,
      roleLabel,
      roleRank,
      mobileMasked: phone ? maskMobile(phone) : '—',
      status,
      statusLabel: LOGIN_STATUS_LABEL[status],
      lastSignInAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
      signIns: u.loginCount ?? 0,
      neverSignedIn: u.lastLoginAt == null && (u.loginCount ?? 0) === 0,
      activeDays: months.map((m) => t?.byMonth.get(m.ym) ?? 0),
      activeLast30: t?.recent ?? 0,
    });
  }
  return { rows, hiddenVacant };
}

/** The role/level filter choices present in the rows: head office, MIS, then rungs top → bottom. Pure. */
export function roleOptions(rows: LoginHistoryRow[], keep?: LoginHistoryRow[]): RoleOption[] {
  const byKey = new Map<string, RoleOption>();
  // `keep`: extra rows whose role must stay offered (the chosen role, even when only hidden people hold it).
  for (const r of [...rows, ...(keep ?? [])]) if (!byKey.has(r.roleKey)) byKey.set(r.roleKey, { key: r.roleKey, label: r.roleLabel, rank: r.roleRank });
  return [...byKey.values()].sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
}

export const LOGIN_SORT_KEYS = ['name', 'employeeId', 'role', 'status', 'lastSignIn', 'signIns', 'm0', 'm1', 'm2', 'm3', 'm4', 'm5'] as const;
export type LoginSortKey = (typeof LOGIN_SORT_KEYS)[number];

export interface LoginFilters {
  role?: string;
  q?: string;
  /** Show removed / left people too (default: hidden — "Hide removed / left people" is on). */
  showLeft?: boolean;
  neverSignedIn?: boolean;
  notActive30?: boolean;
  sort?: LoginSortKey;
  dir?: 'asc' | 'desc';
}

/** Name / employee ID (contains, any case); a digits-only search also matches the END of the mobile. */
function matchesSearch(r: LoginHistoryRow, phoneOf: (userId: string) => string | null, raw: string): boolean {
  const q = raw.trim().toLowerCase();
  if (!q) return true;
  if (r.name.toLowerCase().includes(q)) return true;
  if (r.employeeId && r.employeeId.toLowerCase().includes(q)) return true;
  const digits = q.replace(/[\s-]/g, '');
  // 1–4 digits only: the END of the mobile, i.e. no more than the screen shows. 5+ digits never match a mobile
  // (a full number could otherwise be recovered by probing); they may still match an employee ID above.
  if (/^\d+$/.test(digits) && digits.length <= MOBILE_SEARCH_MAX_DIGITS) {
    const raw = phoneOf(r.userId);
    // A synthetic placeholder phone ('__vacant__:<code>') is not a mobile — never searchable.
    const phone = raw && !isSyntheticPlaceholderPhone(raw) ? raw.replace(/\D/g, '') : '';
    if (phone && phone.endsWith(digits)) return true;
  }
  return false;
}

/** Role + search only (removed / left people included). Pure. */
export function searchedRows(rows: LoginHistoryRow[], f: LoginFilters, phoneOf: (userId: string) => string | null): LoginHistoryRow[] {
  return rows.filter((r) => (!f.role || r.roleKey === f.role) && (!f.q || matchesSearch(r, phoneOf, f.q)));
}

export const isGone = (r: Pick<LoginHistoryRow, 'status'>): boolean => GONE_STATUSES.includes(r.status);

/** The hide rule ("Hide removed / left people" on unless showLeft). Pure. */
export function applyHide(rows: LoginHistoryRow[], f: LoginFilters): LoginHistoryRow[] {
  return f.showLeft === true ? rows : rows.filter((r) => !isGone(r));
}

/** The base set — role, search, hide removed / left — that the checkbox counts are taken over. */
export function baseRows(rows: LoginHistoryRow[], f: LoginFilters, phoneOf: (userId: string) => string | null): LoginHistoryRow[] {
  return applyHide(searchedRows(rows, f, phoneOf), f);
}

/** "Never signed in" / "Not active in the last 30 days" counts over the base set. Pure. */
export function checkboxCounts(base: LoginHistoryRow[]): { neverSignedIn: number; notActive30: number } {
  return { neverSignedIn: base.filter((r) => r.neverSignedIn).length, notActive30: base.filter((r) => r.activeLast30 === 0).length };
}

/** Filters (AND). `phoneOf` gives the real mobile for the last-digits search — the row itself carries only the mask. */
export function filterRows(rows: LoginHistoryRow[], f: LoginFilters, phoneOf: (userId: string) => string | null): LoginHistoryRow[] {
  return applyChecks(baseRows(rows, f, phoneOf), f);
}

/** The two checkboxes on top of the base set. Pure. */
export function applyChecks(base: LoginHistoryRow[], f: LoginFilters): LoginHistoryRow[] {
  return base.filter((r) => (!f.neverSignedIn || r.neverSignedIn) && (!f.notActive30 || r.activeLast30 === 0));
}

const cmpText = (a: string | null, b: string | null) => (a ?? '').localeCompare(b ?? '', 'en', { sensitivity: 'base', numeric: true });

/**
 * Sort (stable; ties by name then user id). Last sign-in: "never" is the oldest — first when ascending, last when
 * descending. Default: name A→Z. Pure.
 */
export function sortRows(rows: LoginHistoryRow[], sort: LoginSortKey = 'name', dir: 'asc' | 'desc' = 'asc'): LoginHistoryRow[] {
  const sign = dir === 'desc' ? -1 : 1;
  const key = (r: LoginHistoryRow): number | string => {
    switch (sort) {
      case 'employeeId':
        return r.employeeId ?? '';
      case 'role':
        return r.roleRank;
      case 'status':
        return r.statusLabel;
      case 'lastSignIn':
        return r.lastSignInAt ? Date.parse(r.lastSignInAt) : -Infinity;
      case 'signIns':
        return r.signIns;
      case 'name':
        return r.name;
      default:
        return r.activeDays[Number(sort.slice(1))] ?? 0;
    }
  };
  return rows
    .map((r) => ({ r, k: key(r) }))
    .sort((a, b) => {
      const c = typeof a.k === 'number' && typeof b.k === 'number' ? (a.k === b.k ? 0 : a.k < b.k ? -1 : 1) : cmpText(String(a.k), String(b.k));
      if (c !== 0) return c * sign;
      return cmpText(a.r.name, b.r.name) || (a.r.userId < b.r.userId ? -1 : a.r.userId > b.r.userId ? 1 : 0);
    })
    .map((x) => x.r);
}

/** Excel rows (one per user, the filtered + sorted list). Mobiles stay masked, like the screen. Pure. */
export function excelRows(rows: LoginHistoryRow[], months: LoginMonth[]): Record<string, unknown>[] {
  return rows.map((r, i) => {
    const out: Record<string, unknown> = {
      'S.No': i + 1,
      Name: r.name,
      'Employee ID': r.employeeId ?? '',
      'Role / level': r.roleLabel,
      Mobile: r.mobileMasked,
      Status: r.statusLabel,
      'Last sign-in (IST)': r.lastSignInAt ? istDateTimeCell(new Date(r.lastSignInAt)) : NEVER_SIGNED_IN_TEXT,
      'Sign-ins': r.signIns,
    };
    months.forEach((m, c) => {
      out[`Active days ${m.label}${c === 0 ? ' (this month)' : c === 1 ? ' (last month)' : ''}`] = r.activeDays[c] ?? 0;
    });
    out['Active days (last 30 days)'] = r.activeLast30;
    return out;
  });
}

/** The filters in words, for the Excel's About sheet. Pure. */
export function filtersInWords(f: LoginFilters, roles: RoleOption[]): string {
  const parts: string[] = [];
  if (f.role) parts.push(`Role / level: ${roles.find((r) => r.key === f.role)?.label ?? f.role}`);
  if (f.q?.trim()) parts.push(`Search: "${f.q.trim()}"`);
  if (f.neverSignedIn) parts.push('Never signed in');
  if (f.notActive30) parts.push(`Not active in the last ${NOT_ACTIVE_DAYS} days`);
  parts.push(f.showLeft ? 'Removed / left people shown' : 'Removed / left people hidden');
  return parts.join(' · ');
}
