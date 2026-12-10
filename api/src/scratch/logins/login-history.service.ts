/**
 * Scratch cards — "Login history" (owner decision 2026-12-09). TENANT-SCOPED, READ-ONLY (the only write is the
 * EXPORT audit row of a download).
 *
 *   GET /scratch/login-history              one page of the brand's people (filters + sort + paging) + the month
 *                                           columns, the role/level choices and the filter counts
 *   GET /scratch/login-history/export.xlsx  every filtered row (same filters + sort), plus an About sheet
 *
 * Who: head office (CLIENT_ADMIN) and an ASSUMED GIFSY_ADMIN — nobody else (not MIS, not sales). Tenant = the JWT
 * `clientId` only. People = every user of the brand with a sales role, CLIENT_ADMIN or MIS_USER — inactive, suspended
 * and removed users included and marked. Rules + column definitions: login-history.rules.ts.
 *
 * Scale: ~1,000 people (Pladis). One users read (+ their hierarchy row; small rows), one AGGREGATE activity query over
 * 6 IST months — counted in SQL (GROUP BY user + IST month, plus a FILTER count for the last 30 days), so Node gets at
 * most 6 rows per person, never the raw day rows. Activity is scoped by userId IN the brand's users (NOT
 * activity.clientId, like the Session Report: activity may be stamped under an assumed context), in chunks.
 * Filtering / sorting / paging run in memory on the server over those ~1k rows so the screen and the Excel agree.
 */
import { ForbiddenException, Injectable } from '@nestjs/common';
import { ZONAL_LEVEL_CODE } from '../../sales/zonal';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { buildXlsx } from '../../common/xlsx';
import { istDateKey, istDateTimeCell } from '../../common/ist-date';
import {
  ACTIVITY_TRACKING_NOTE,
  ACTIVITY_TRACKING_START,
  applyChecks,
  applyHide,
  isGone,
  searchedRows,
  buildRows,
  checkboxCounts,
  excelRows,
  filtersInWords,
  istMonthsBack,
  LOGIN_HISTORY_DEFAULT_PAGE_SIZE,
  LOGIN_HISTORY_EXPLANATION,
  LOGIN_HISTORY_MAX_PAGE_SIZE,
  LOGIN_HISTORY_ROLE_MESSAGE,
  LOGIN_HISTORY_USER_ROLES,
  NOT_ACTIVE_DAYS,
  formerCodeOf,
  notActiveCutoffKey,
  resolveFormerRungs,
  roleOptions,
  sortRows,
  tallyAggregates,
  windowStartOf,
  type ActivityAggregate,
  type LoginFilters,
  type LoginHistoryRow,
  type LoginMonth,
  type RoleOption,
  type UserIn,
} from './login-history.rules';

const ID_CHUNK = 5000;

export interface LoginHistoryPage {
  months: LoginMonth[];
  rows: LoginHistoryRow[];
  /** Rows matching the filters. */
  total: number;
  /**
   * Everyone listed (no filters) — NET of removed / left people while "Hide removed / left people" is on, so the
   * screen's "N of M" never counts people it can't show.
   */
  totalPeople: number;
  /** Removed / left people matching role + search (before the two checkboxes) — the hide checkbox's "(N)". */
  hiddenLeftCount: number;
  /** Of those, how many ALSO pass the two checkboxes — what "Show them" would actually add (0 ⇒ no such offer). */
  hiddenLeftMatchingCount: number;
  page: number;
  pageSize: number;
  roles: RoleOption[];
  /** Over the role + search + hide-removed/left set (not the two checkboxes): never signed in / not active 30 days. */
  counts: { neverSignedIn: number; notActive30: number };
  /** Vacant hierarchy positions with no sign-in history — not people, so not listed (said on screen). */
  hiddenVacant: number;
  notActiveDays: number;
  explanation: string;
  /** "Active days are counted from 30 Jun 2026, when tracking started." */
  trackingNote: string;
  trackingStartedOn: string;
  generatedAt: string;
}

interface Loaded {
  months: LoginMonth[];
  rows: LoginHistoryRow[];
  hiddenVacant: number;
  phones: Map<string, string | null>;
  now: Date;
}

@Injectable()
export class ScratchLoginHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  /** HO (CLIENT_ADMIN) or an ASSUMED GIFSY_ADMIN; tenant = JWT clientId only. */
  private clientOf(user: JwtPayload): string {
    const ho = user.role === 'CLIENT_ADMIN';
    const gifsy = user.role === 'GIFSY_ADMIN' && user.assumed === true;
    if (!(ho || gifsy) || !user.clientId) throw new ForbiddenException(LOGIN_HISTORY_ROLE_MESSAGE);
    return user.clientId;
  }

  private async load(clientId: string, now = new Date()): Promise<Loaded> {
    const users = (await this.prisma.user.findMany({
      // deletedAt NOT filtered: removed users are listed (marked "Removed").
      where: { clientId, role: { in: [...LOGIN_HISTORY_USER_ROLES] } },
      select: {
        id: true,
        name: true,
        phone: true,
        role: true,
        status: true,
        deletedAt: true,
        lastLoginAt: true,
        loginCount: true,
        salesUser: { select: { employeeCode: true, deletedAt: true, hierarchyLevel: { select: { code: true, level: true, clientId: true, name: true } } } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    })) as UserIn[];

    // Old logins of positions since filled have no hierarchy row: give them the rung they held (same role key as the
    // live holders). Two small tenant-scoped reads, only when such logins exist.
    const orphans = users.filter((u) => !u.salesUser && u.role.startsWith('SALES_'));
    if (orphans.length) {
      const codes = [...new Set(orphans.map((u) => formerCodeOf(u.name)).filter((c): c is string => !!c))];
      const [levels, positions] = await Promise.all([
        this.prisma.salesHierarchyLevel.findMany({ where: { clientId }, select: { code: true, level: true } }),
        codes.length
          ? this.prisma.salesUser.findMany({
              where: { clientId, employeeCode: { in: codes } },
              select: { employeeCode: true, hierarchyLevel: { select: { code: true, level: true, clientId: true } } },
            })
          : Promise.resolve([] as { employeeCode: string; hierarchyLevel: { code: string; level: number; clientId: string } | null }[]),
      ]);
      const byCode = new Map<string, { code: string; level: number }>();
      for (const p of positions) if (p.hierarchyLevel && p.hierarchyLevel.clientId === clientId) byCode.set(p.employeeCode, { code: p.hierarchyLevel.code, level: p.hierarchyLevel.level });
      resolveFormerRungs(users, byCode, levels);
    }

    const months = istMonthsBack(now);
    // activityDate is a DATE holding the IST day, so to_char(…,'YYYY-MM') is the IST month (Session Report rule).
    const sinceKey = windowStartOf(months).toISOString().slice(0, 10);
    const cutoffKey = notActiveCutoffKey(now);
    const aggregates: ActivityAggregate[] = [];
    const ids = users.map((u) => u.id);
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const part = await this.prisma.$queryRaw<ActivityAggregate[]>(Prisma.sql`
        SELECT "userId",
               to_char("activityDate", 'YYYY-MM') AS ym,
               count(*)::int AS days,
               (count(*) FILTER (WHERE "activityDate" >= ${cutoffKey}::date))::int AS recent
          FROM "user_activity_day"
         WHERE "userId" IN (${Prisma.join(ids.slice(i, i + ID_CHUNK))})
           AND "activityDate" >= ${sinceKey}::date
         GROUP BY 1, 2`);
      aggregates.push(...part);
    }
    const tallies = tallyAggregates(aggregates);
    // The zonal admins' option label = the tenant's name for the zonal level (one read, only when there are any).
    const zonalLabel = users.some((u) => u.role === 'ZONAL_ADMIN')
      ? ((await this.prisma.salesHierarchyLevel.findFirst({ where: { clientId, code: ZONAL_LEVEL_CODE }, select: { name: true } }))?.name ?? null)
      : null;
    const { rows, hiddenVacant } = buildRows(clientId, users, tallies, months, { zonalLabel });
    return { months, rows, hiddenVacant, phones: new Map(users.map((u) => [u.id, u.phone])), now };
  }

  private static filtersOf(q: LoginFilters): LoginFilters {
    return { role: q.role || undefined, q: q.q?.trim() || undefined, showLeft: q.showLeft === true, neverSignedIn: q.neverSignedIn === true, notActive30: q.notActive30 === true, sort: q.sort, dir: q.dir };
  }

  /**
   * The ONE view both the screen and the Excel use: role + search → (hide) → base (checkbox counts) → checkboxes →
   * sort. Role choices come from the visible set (a role held only by hidden people is not offered while hidden —
   * except the role currently chosen). Pure.
   */
  private static view(rows: LoginHistoryRow[], f: LoginFilters, phones: Map<string, string | null>) {
    const phoneOf = (id: string) => phones.get(id) ?? null;
    const searched = searchedRows(rows, f, phoneOf);
    const base = applyHide(searched, f);
    const visibleAll = applyHide(rows, f);
    return {
      base,
      filtered: sortRows(applyChecks(base, f), f.sort, f.dir),
      hiddenLeftCount: searched.filter(isGone).length,
      hiddenLeftMatchingCount: f.showLeft === true ? 0 : applyChecks(searched.filter(isGone), f).length,
      totalPeople: visibleAll.length,
      roles: roleOptions(visibleAll, f.role ? rows.filter((r) => r.roleKey === f.role) : undefined),
    };
  }

  async list(user: JwtPayload, q: LoginFilters & { page?: number; pageSize?: number }): Promise<LoginHistoryPage> {
    const clientId = this.clientOf(user);
    const { months, rows, hiddenVacant, phones, now } = await this.load(clientId);
    const f = ScratchLoginHistoryService.filtersOf(q);
    const v = ScratchLoginHistoryService.view(rows, f, phones);
    const filtered = v.filtered;
    const pageSize = Math.min(Math.max(q.pageSize ?? LOGIN_HISTORY_DEFAULT_PAGE_SIZE, 1), LOGIN_HISTORY_MAX_PAGE_SIZE);
    const lastPage = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.min(Math.max(q.page ?? 1, 1), lastPage);
    return {
      months,
      rows: filtered.slice((page - 1) * pageSize, page * pageSize),
      total: filtered.length,
      totalPeople: v.totalPeople,
      hiddenLeftCount: v.hiddenLeftCount,
      hiddenLeftMatchingCount: v.hiddenLeftMatchingCount,
      page,
      pageSize,
      roles: v.roles,
      counts: checkboxCounts(v.base),
      hiddenVacant,
      notActiveDays: NOT_ACTIVE_DAYS,
      explanation: LOGIN_HISTORY_EXPLANATION,
      trackingNote: ACTIVITY_TRACKING_NOTE,
      trackingStartedOn: ACTIVITY_TRACKING_START,
      generatedAt: now.toISOString(),
    };
  }

  async exportXlsx(user: JwtPayload, q: LoginFilters): Promise<{ buffer: Buffer; filename: string; rows: number }> {
    const clientId = this.clientOf(user);
    const { months, rows, hiddenVacant, phones, now } = await this.load(clientId);
    const f = ScratchLoginHistoryService.filtersOf(q);
    const v = ScratchLoginHistoryService.view(rows, f, phones);
    const filtered = v.filtered;
    const about: [string, string][] = [
      ['How to read it', LOGIN_HISTORY_EXPLANATION],
      ['Last sign-in', 'Date and time (India time) of the most recent OTP sign-in. "Never signed in" = no sign-in recorded.'],
      ['Active days', `Days in that month (India time) on which the person used the app. ${ACTIVITY_TRACKING_NOTE} Earlier days read 0.`],
      ['Mobile', 'Only the last 4 digits are shown.'],
      ['Status', '"Left (position now vacant)" = the person left and the position is still vacant. "Left" = the person left and someone new now holds the position. "Removed" = the login or the hierarchy entry was removed.'],
      ['Filters', filtersInWords(f, roleOptions(rows))],
      ['Rows', `${filtered.length} of ${v.totalPeople} people`],
      ...(!f.showLeft && v.hiddenLeftCount > 0
        ? ([['Not included', `${v.hiddenLeftCount} removed / left ${v.hiddenLeftCount === 1 ? 'person' : 'people'} not included ("Hide removed / left people" was on).`]] as [string, string][])
        : []),
      ...(hiddenVacant > 0 ? ([['Not listed', `${hiddenVacant} empty position record(s) in the hierarchy (vacant, or since filled by someone new) with no sign-in history — not people.`]] as [string, string][]) : []),
      ['Made at', `${istDateTimeCell(now)} (India time)`],
    ];
    const sheetRows = excelRows(filtered, months);
    const buffer = buildXlsx([
      { name: 'Login history', rows: sheetRows.length ? sheetRows : [{ Note: 'No one matches these filters.' }] },
      { name: 'About', rows: about.map(([k, v]) => ({ 'About this file': k, Notes: v })) },
    ]);
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'EXPORT',
        entityType: 'ScratchLoginHistory',
        entityId: clientId,
        metadata: { clientId, rows: filtered.length, filters: { ...f }, actorRole: user.role } as Prisma.InputJsonValue,
      },
    });
    return { buffer, filename: `scratch-login-history-${istDateKey(now)}.xlsx`, rows: filtered.length };
  }
}
