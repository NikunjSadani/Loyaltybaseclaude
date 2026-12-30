import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * THE one definition of "an installed user of this tenant" (owner-approved 2026-12-30, all tenants) — shared by
 *   • the App Adoption page ("Installed to home screen" — PwaAdoptionService.adoption),
 *   • the "Download installed users" Excel (exports/kinds/batch2/app-installed-users.kind.ts), and
 *   • the Session Report's "App Installed" column (reports.service.ts sessionReport),
 * so the page number, the file's row count (no filters) and the Session Report's "Yes" rows always agree.
 *
 * A user is installed when EITHER signal is present (UNION, each user counted once):
 *   a) INSTALL BEACON — a pwa_install row (written by the client InstallBeacon when the app runs standalone):
 *      tenantInstallWhere(clientId) below; carries the platform (Android / iOS / Desktop / Other).
 *   b) INSTALLED-APP ACTIVITY — ≥ 1 user_activity_day row with appUsed = true (the server saw the installed app's
 *      X-Client-Medium=app header on an authenticated request): tenantAppActivityWhere(clientId) below. Activity rows
 *      store no User-Agent, so a user seen ONLY this way has NO recorded platform — never guessed.
 *   (b) exists because the beacon can miss: before 2026-12-30 it fired once per browser session at mount, so a user who
 *   opened the app on the login screen (or with an expired session) got a 401 and was never recorded.
 *
 * Tenant membership is the SAME for both sources:
 *   • the row is stamped with this tenant (pwa_install.clientId / user_activity_day.clientId), AND
 *   • the user BELONGS to this tenant (user.clientId) — a Gifsy operator who opened the app while assumed into the
 *     tenant leaves rows stamped with it, but is not one of the tenant's users, AND
 *   • the user is not soft-deleted (owner policy: removed users' phone numbers must not circulate). Inactive /
 *     suspended users still count — they did install the app.
 */
export function tenantInstallWhere(clientId: string): Prisma.PwaInstallWhereInput {
  return { clientId, user: { clientId, deletedAt: null } };
}

/**
 * Source (b): installed-app activity days of this tenant's own, non-deleted users.
 * Known limit (L2, accepted): activity rows carry the JWT's ACTIVE clientId, so a Gifsy operator's own app use while
 * NOT assumed lands on their home tenant (e.g. gifsy) and counts them as installed THERE — never in a client tenant
 * (user.clientId must equal the tenant).
 */
export function tenantAppActivityWhere(clientId: string): Prisma.UserActivityDayWhereInput {
  return { clientId, appUsed: true, user: { clientId, deletedAt: null } };
}

export interface InstalledUser {
  userId: string;
  /** Stored pwa_install platforms (ANDROID | IOS | DESKTOP | OTHER). EMPTY = seen only via activity (not recorded). */
  platforms: Set<string>;
  /** Number of pwa_install rows (one per user × platform); 0 for an activity-only user. */
  installRows: number;
  /**
   * Beacon user: the exact first pwa_install.installedAt. Activity-only user: 00:00 IST of the FIRST IST calendar day
   * seen using the installed app (a DAY, not a time — render it with istDateKey, see `activityOnly`).
   */
  firstAt: Date;
  /** Beacon user: latest pwa_install.lastSeenAt (null when unknown). Activity-only: 00:00 IST of the LAST such day. */
  lastAt: Date | null;
  /**
   * true = no pwa_install row; counted only because the server saw the installed app in use. firstAt / lastAt are
   * then IST calendar DAYS (00:00 IST instants) — show them date-only.
   */
  activityOnly: boolean;
  /** The user's role when known from the install read (null for an activity-only user — read it separately). */
  role: string | null;
}

export type InstalledUsersPrisma = Pick<PrismaService, 'pwaInstall' | 'userActivityDay'>;

/**
 * A Prisma DATE value (an IST calendar day, returned as UTC midnight of that Y-M-D) → the instant of 00:00 IST of that
 * day. So `since` filters (00:00 IST) and sorting compare like with like, and istDateKey(result) gives back the same
 * Y-M-D (no timezone shift of the DATE).
 */
export function istDayStartOfDate(d: Date | null | undefined): Date | null {
  if (!d) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - (5 * 60 + 30) * 60_000);
}

/**
 * Load every installed user of ONE tenant: exactly TWO tenant-wide reads whatever the tenant size — the install
 * rows (one small row per user × platform) and ONE grouped aggregate over the installed-app activity days (one row per
 * user: min / max activityDate). Never a per-user query. Activity only ADDS users with no beacon row; a beacon user's
 * dates and platforms come from pwa_install alone (unchanged behaviour).
 */
export async function loadTenantInstalledUsers(
  prisma: InstalledUsersPrisma,
  clientId: string,
): Promise<Map<string, InstalledUser>> {
  const [installs, activity] = await Promise.all([
    prisma.pwaInstall.findMany({
      where: tenantInstallWhere(clientId),
      select: { userId: true, platform: true, installedAt: true, lastSeenAt: true, user: { select: { role: true } } },
    }),
    prisma.userActivityDay.groupBy({
      by: ['userId'],
      where: tenantAppActivityWhere(clientId),
      // activityDate = the IST calendar DAY (a DATE column) — the only app-specific time an activity row carries.
      _min: { activityDate: true },
      _max: { activityDate: true },
    }),
  ]);

  const out = new Map<string, InstalledUser>();
  const later = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : b > a ? b : a);
  for (const i of installs) {
    const cur = out.get(i.userId);
    if (!cur) {
      out.set(i.userId, {
        userId: i.userId,
        platforms: new Set([i.platform]),
        installRows: 1,
        firstAt: i.installedAt,
        lastAt: i.lastSeenAt ?? null,
        activityOnly: false,
        role: i.user?.role ?? null,
      });
      continue;
    }
    cur.platforms.add(i.platform);
    cur.installRows += 1;
    if (i.installedAt < cur.firstAt) cur.firstAt = i.installedAt;
    cur.lastAt = later(cur.lastAt, i.lastSeenAt ?? null);
    cur.role = cur.role ?? i.user?.role ?? null;
  }
  for (const g of activity) {
    // A user WITH a beacon row keeps its exact beacon installedAt / lastSeenAt untouched: the activity row's
    // firstSeenAt / lastSeenAt cover the WHOLE day in ANY medium (browser too), so they say nothing app-specific.
    if (out.has(g.userId)) continue;
    const first = istDayStartOfDate(g._min?.activityDate ?? null);
    const last = istDayStartOfDate(g._max?.activityDate ?? null);
    const firstAt = first ?? last;
    if (!firstAt) continue; // an aggregate row always has both; defensive
    out.set(g.userId, {
      userId: g.userId,
      platforms: new Set(),
      installRows: 0,
      firstAt,
      lastAt: last,
      activityOnly: true,
      role: null,
    });
  }
  return out;
}
