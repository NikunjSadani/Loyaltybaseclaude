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

/** Source (b): installed-app activity days of this tenant's own, non-deleted users. */
export function tenantAppActivityWhere(clientId: string): Prisma.UserActivityDayWhereInput {
  return { clientId, appUsed: true, user: { clientId, deletedAt: null } };
}

export interface InstalledUser {
  userId: string;
  /** Stored pwa_install platforms (ANDROID | IOS | DESKTOP | OTHER). EMPTY = seen only via activity (not recorded). */
  platforms: Set<string>;
  /** Number of pwa_install rows (one per user × platform); 0 for an activity-only user. */
  installRows: number;
  /** Earliest of: first install (pwa_install.installedAt) and first installed-app activity (firstSeenAt). */
  firstAt: Date;
  /** Latest of: install lastSeenAt and installed-app activity lastSeenAt (null when neither is known). */
  lastAt: Date | null;
  /** true = no pwa_install row; counted only because the server saw the installed app in use. */
  activityOnly: boolean;
  /** The user's role when known from the install read (null for an activity-only user — read it separately). */
  role: string | null;
}

export type InstalledUsersPrisma = Pick<PrismaService, 'pwaInstall' | 'userActivityDay'>;

/**
 * Load every installed user of ONE tenant: exactly TWO tenant-wide reads whatever the tenant size — the install
 * rows (one small row per user × platform) and ONE grouped aggregate over the installed-app activity days (one row per
 * user: min firstSeenAt / max lastSeenAt). Never a per-user query.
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
      _min: { firstSeenAt: true },
      _max: { lastSeenAt: true },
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
    const first = g._min?.firstSeenAt ?? null;
    const last = g._max?.lastSeenAt ?? null;
    const cur = out.get(g.userId);
    if (cur) {
      if (first && first < cur.firstAt) cur.firstAt = first;
      cur.lastAt = later(cur.lastAt, last);
      continue;
    }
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
