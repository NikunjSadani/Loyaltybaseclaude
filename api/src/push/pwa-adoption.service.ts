import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PwaPlatform } from './dto/push.dto';
import { loadTenantInstalledUsers } from './installed-users';

// The ONE definition of "an installed user of this tenant" (install beacon ∪ installed-app activity) lives in
// ./installed-users.ts — shared by this page, the installed-users Excel and the Session Report. Re-exported here for
// existing importers.
export { tenantInstallWhere, tenantAppActivityWhere, loadTenantInstalledUsers } from './installed-users';

/**
 * byPlatform bucket for users counted only via installed-app activity (no install beacon → the platform was never
 * recorded; activity rows store no User-Agent). Never guessed as Android.
 */
export const PLATFORM_NOT_RECORDED = 'NOT_RECORDED';

/** OS bucket derived from a stored userAgent. */
type OsBucket = 'Android' | 'iOS' | 'Desktop' | 'Other';

export interface AdoptionReport {
  clientId: string;
  subscribed: {
    users: number; // distinct users with ≥1 push subscription
    devices: number; // total subscription rows
    byRole: { role: string; users: number }[];
    byOs: { os: OsBucket; users: number }[];
  };
  installed: {
    users: number; // distinct users of this tenant (not deleted) who opened the installed app — see installed-users.ts
    devices: number; // pwa_install rows (one per user × platform) + 1 per activity-only user (device not recorded)
    byRole: { role: string; users: number }[];
    byPlatform: { platform: string; users: number }[];
  };
}

/**
 * PwaAdoptionService — PWA adoption analytics + the install beacon write.
 *
 * Two independent signals:
 *   • "Notifications enabled"  → push_subscription rows (who granted push permission).
 *   • "Installed to home screen" → pwa_install rows (a client beacon fired when the app
 *     was launched standalone) ∪ users the server saw using the installed app
 *     (user_activity_day.appUsed) — see installed-users.ts. A user can do one without the other.
 *
 * All reads are TENANT-SCOPED by the caller's clientId (CLIENT_ADMIN sees their own
 * tenant; a GIFSY_ADMIN sees whichever tenant they've assumed — mirrors every other
 * admin aggregation). The install write stamps userId/clientId from the JWT, never the body.
 */
@Injectable()
export class PwaAdoptionService {
  constructor(private readonly prisma: PrismaService) {}

  /** Upsert the installed-PWA beacon for the current user+platform (refreshes lastSeenAt). */
  async recordInstall(
    userId: string,
    clientId: string,
    platform: PwaPlatform,
    userAgent: string | null,
  ): Promise<{ ok: true }> {
    const now = new Date();
    await this.prisma.pwaInstall.upsert({
      where: { userId_platform: { userId, platform } },
      create: { userId, clientId, platform, userAgent, lastSeenAt: now },
      update: { lastSeenAt: now, clientId, userAgent },
    });
    return { ok: true };
  }

  /** Tenant-scoped adoption stats for the admin "App Adoption" page. */
  async adoption(clientId: string): Promise<AdoptionReport> {
    // ── Notifications enabled (push_subscription) ──
    const subs = await this.prisma.pushSubscription.findMany({
      where: { clientId },
      select: { userId: true, userAgent: true, user: { select: { role: true } } },
    });

    const subUsers = new Set<string>();
    const roleUsers = new Map<string, Set<string>>();
    const osUsers = new Map<OsBucket, Set<string>>();
    for (const s of subs) {
      subUsers.add(s.userId);
      const role = s.user?.role ?? 'UNKNOWN';
      (roleUsers.get(role) ?? roleUsers.set(role, new Set()).get(role)!).add(s.userId);
      const os = this.osBucket(s.userAgent);
      (osUsers.get(os) ?? osUsers.set(os, new Set()).get(os)!).add(s.userId);
    }

    // ── Installed to home screen — the shared definition (install beacon ∪ installed-app activity), the same
    //    population as the installed-users Excel and the Session Report's "App Installed". ──
    const installed = await loadTenantInstalledUsers(this.prisma, clientId);
    // Activity-only users carry no role from the install read: ONE users read for all of them (never per user).
    const needRole = [...installed.values()].filter((u) => u.role === null).map((u) => u.userId);
    if (needRole.length) {
      const roles = await this.prisma.user.findMany({
        where: { id: { in: needRole }, clientId, deletedAt: null },
        select: { id: true, role: true },
      });
      for (const r of roles) {
        const u = installed.get(r.id);
        if (u) u.role = r.role;
      }
    }
    const platformUsers = new Map<string, Set<string>>();
    const installRoleUsers = new Map<string, Set<string>>();
    let devices = 0;
    for (const u of installed.values()) {
      // Activity-only → "Not recorded" (one device: we know they used the installed app somewhere, not on what).
      const platforms = u.platforms.size ? [...u.platforms] : [PLATFORM_NOT_RECORDED];
      devices += u.platforms.size ? u.installRows : 1;
      for (const p of platforms) (platformUsers.get(p) ?? platformUsers.set(p, new Set()).get(p)!).add(u.userId);
      const role = u.role ?? 'UNKNOWN';
      (installRoleUsers.get(role) ?? installRoleUsers.set(role, new Set()).get(role)!).add(u.userId);
    }

    return {
      clientId,
      subscribed: {
        users: subUsers.size,
        devices: subs.length,
        byRole: [...roleUsers.entries()]
          .map(([role, set]) => ({ role, users: set.size }))
          .sort((a, b) => b.users - a.users),
        byOs: [...osUsers.entries()]
          .map(([os, set]) => ({ os, users: set.size }))
          .sort((a, b) => b.users - a.users),
      },
      installed: {
        users: installed.size,
        // One pwa_install row per (user, platform) → "across N devices" like the notifications card; an activity-only
        // user (platform not recorded) counts as one device.
        devices,
        byRole: [...installRoleUsers.entries()]
          .map(([role, set]) => ({ role, users: set.size }))
          .sort((a, b) => b.users - a.users),
        byPlatform: [...platformUsers.entries()]
          .map(([platform, set]) => ({ platform, users: set.size }))
          .sort((a, b) => b.users - a.users),
      },
    };
  }

  /** Bucket a stored userAgent into a coarse OS for the adoption breakdown. */
  private osBucket(ua: string | null): OsBucket {
    const s = ua ?? '';
    if (/Android/i.test(s)) return 'Android';
    if (/iPhone|iPad|iPod/i.test(s)) return 'iOS';
    if (/Windows|Macintosh|Linux|CrOS/i.test(s)) return 'Desktop';
    return 'Other';
  }
}
