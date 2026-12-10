import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ScratchModule } from '../scratch.module';
import { SCRATCH_ONLY_ALLOWED_KEY } from './scratch-only-allowed.decorator';
import { SCRATCH_ONLY_CLOCK, ScratchOnlyClientsService } from './scratch-only-clients.service';

import {
  SCRATCH_ONLY_BLOCKED_CODE,
  SCRATCH_ONLY_BLOCKED_MESSAGE,
  SCRATCH_ONLY_EXEMPT_ROLES,
  SCRATCH_PORTAL_ONLY_ROLE_MESSAGE,
  SCRATCH_PORTAL_ONLY_ROLES,
} from './scratch-only.constants';

export {
  SCRATCH_ONLY_BLOCKED_CODE,
  SCRATCH_ONLY_BLOCKED_MESSAGE,
  SCRATCH_ONLY_EXEMPT_ROLES,
  SCRATCH_PORTAL_ONLY_ROLE_MESSAGE,
  SCRATCH_PORTAL_ONLY_ROLES,
};
/** One WARN per (brand, route) per this window. */
export const SCRATCH_ONLY_WARN_EVERY_MS = 60_000;
const WARN_KEYS_MAX = 2_000;

type ModuleRef = { module?: unknown; forwardRef?: () => unknown } | (abstract new (...args: never[]) => unknown);

/**
 * Every controller declared by ScratchModule or any module it imports (recursively). Read from Nest's @Module
 * metadata, so a controller added to any scratch sub-module is allowed automatically. The spec pins that every
 * entry is a `scratch/…` or `public/scratch/…` controller (so a shared module imported by a scratch sub-module can
 * never silently widen the allow-list).
 */
export function collectModuleControllers(root: unknown): Set<unknown> {
  const out = new Set<unknown>();
  const seen = new Set<unknown>();
  const visit = (ref: unknown) => {
    let mod = ref as ModuleRef | undefined;
    if (mod && typeof mod === 'object' && 'forwardRef' in mod && typeof mod.forwardRef === 'function') mod = mod.forwardRef() as ModuleRef;
    if (!mod || seen.has(mod)) return;
    seen.add(mod);
    // Dynamic module: `{ module, controllers?, imports? }` — its static metadata lives on `.module`.
    if (typeof mod === 'object' && 'module' in mod && mod.module) {
      const dyn = mod as { module: unknown; controllers?: unknown[]; imports?: unknown[] };
      (dyn.controllers ?? []).forEach((c) => out.add(c));
      (dyn.imports ?? []).forEach(visit);
      visit(dyn.module);
      return;
    }
    if (typeof mod !== 'function') return;
    ((Reflect.getMetadata('controllers', mod) as unknown[] | undefined) ?? []).forEach((c) => out.add(c));
    ((Reflect.getMetadata('imports', mod) as unknown[] | undefined) ?? []).forEach(visit);
  };
  visit(root);
  return out;
}

export const SCRATCH_MODULE_CONTROLLERS: ReadonlySet<unknown> = collectModuleControllers(ScratchModule);

/**
 * ScratchOnlyGuard — ⚠️ PLATFORM-WIDE global guard (owner-approved + re-confirmed 2026-12-09).
 *
 * A **scratch-only** brand (`clients.features.scratchOnly === true`) runs ONLY the scratch-card portal. Until now only
 * the frontend hid the loyalty menus; this guard makes the backend refuse that brand's own staff on every other
 * module. Registered after JwtAuthGuard / RolesGuard / TenantGuard (so `req.user` is set).
 *
 * It refuses ONLY when ALL hold:
 *   - the route is not @Public (outlet pages /public/scratch/**, webhooks, health, tenant routing are untouched);
 *   - the request is authenticated (`req.user.clientId` set);
 *   - the user is NOT GIFSY_ADMIN / GIFSY_STAFF;
 *   - the route is NOT allowed: any controller of the scratch module (incl. GET /scratch/landing), or a shared
 *     controller / handler marked @ScratchOnlyAllowed();
 *   - `user.clientId` is in the scratch-only set (ScratchOnlyClientsService — in memory, refreshed every 60 s).
 * → 403 `{ success:false, error: SCRATCH_ONLY_BLOCKED_MESSAGE, details: { code: 'SCRATCH_ONLY_BLOCKED' } }` + a WARN
 * (route + role + clientId, at most once a minute per brand+route).
 *
 * ZONAL_ADMIN (ZTMSE phase 1, ⚠️ PLATFORM-WIDE owner-approved 2026-12-10 — SCRATCH_PORTAL_ONLY_ROLES): that login is
 * refused the same way on EVERY brand (mixed brands included), with SCRATCH_PORTAL_ONLY_ROLE_MESSAGE — a defence in
 * depth behind RolesGuard (ZONAL_ADMIN is in no @Roles outside the scratch module), covering the role-open handlers.
 *
 * Every other brand (Deoleo, Bajaj, …) is never in the set → always passes (no ZONAL_ADMIN login exists there). The allowed-route check is metadata only
 * and runs first, so an allowed route never even consults the set.
 *
 * SHARED ALLOW-LIST (@ScratchOnlyAllowed — each entry is called by the scratch portal, the two /admin pages a
 * scratch-only CLIENT_ADMIN may open, or a layout those render; the pinned list + call sites live in
 * scratch-only.allow-list.spec.ts, which checks it against the runtime metadata of every app controller):
 *   (per HANDLER only — no whole-controller allowances; @Public sign-in / OTP / refresh need none)
 *   AuthController me, logoutAll              — session identity + self-service "log out from all devices"
 *   NotificationsController list, unreadCount, markRead, markAllRead — admin-layout notification bell
 *   PushController reportInstall, getVapidPublicKey, subscribe, unsubscribe — root-layout PWA push + install beacon
 *   AdminFeatureFlagsController.getFeatures   — admin layout flag read
 *   TenantSettingsController.get              — admin layout (useGifsySettings)
 *   OffPortalPaymentsController.presence      — admin layout (CLIENT_ADMIN nav probe)
 *   AdminHierarchyConfigController get, save  — Employee Hierarchy page
 *   AdminSalesUsersController options, byCode, update, retrySignOut — Employee Hierarchy page + EditUserModal
 *   ExportsController list, get, download     — Downloads page (scratch export kinds ONLY for scratch-only staff)
 *   SalesController.getMe                     — sales layout (own record), passed through before /scratch/home
 */
@Injectable()
export class ScratchOnlyGuard implements CanActivate {
  private readonly logger = new Logger('ScratchOnlyGuard');
  private readonly warnedAt = new Map<string, number>();

  constructor(
    private readonly reflector: Reflector,
    private readonly clients: ScratchOnlyClientsService,
    // Test seam only (no provider registers this token → Nest injects undefined → Date.now).
    @Optional() @Inject(SCRATCH_ONLY_CLOCK) private readonly now: () => number = Date.now,
  ) {}

  /** Metadata-only: is this route open to a scratch-only brand's staff? */
  isAllowedRoute(context: ExecutionContext): boolean {
    if (SCRATCH_MODULE_CONTROLLERS.has(context.getClass())) return true;
    return (
      this.reflector.getAllAndOverride<boolean>(SCRATCH_ONLY_ALLOWED_KEY, [context.getHandler(), context.getClass()]) === true
    );
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const isPublic = this.reflector.getAllAndOverride<boolean>('isPublic', [context.getHandler(), context.getClass()]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<{ user?: JwtPayload; method?: string; originalUrl?: string; route?: { path?: string } }>();
    const user = req.user;
    if (!user || typeof user.clientId !== 'string' || user.clientId === '') return true;
    if (SCRATCH_ONLY_EXEMPT_ROLES.includes(user.role)) return true;
    if (this.isAllowedRoute(context)) return true;
    const portalOnlyRole = SCRATCH_PORTAL_ONLY_ROLES.includes(user.role);
    if (!portalOnlyRole && !(await this.clients.isScratchOnly(user.clientId))) return true;

    this.warnRefusal(context, req, user);
    throw new ForbiddenException({
      message: portalOnlyRole ? SCRATCH_PORTAL_ONLY_ROLE_MESSAGE : SCRATCH_ONLY_BLOCKED_MESSAGE,
      details: { code: SCRATCH_ONLY_BLOCKED_CODE },
    });
  }

  private warnRefusal(
    context: ExecutionContext,
    req: { method?: string; route?: { path?: string }; originalUrl?: string },
    user: JwtPayload,
  ): void {
    const handlerKey = `${context.getClass().name}.${context.getHandler().name}`;
    const key = `${user.clientId}|${handlerKey}`;
    const t = this.now();
    const last = this.warnedAt.get(key);
    if (last !== undefined && t - last < SCRATCH_ONLY_WARN_EVERY_MS) return;
    if (this.warnedAt.size >= WARN_KEYS_MAX) {
      for (const [k, at] of this.warnedAt) if (t - at >= SCRATCH_ONLY_WARN_EVERY_MS) this.warnedAt.delete(k);
      if (this.warnedAt.size >= WARN_KEYS_MAX) this.warnedAt.clear();
    }
    this.warnedAt.set(key, t);
    const route = `${req.method ?? '?'} ${req.route?.path ?? (req.originalUrl ?? '?').split('?')[0]}`;
    this.logger.warn(
      `Refused (${SCRATCH_ONLY_BLOCKED_CODE}): scratch-only brand clientId=${user.clientId} role=${user.role} → ${route} (${handlerKey}). Further refusals for this brand+route are not logged for ${SCRATCH_ONLY_WARN_EVERY_MS / 1000}s.`,
    );
  }
}
