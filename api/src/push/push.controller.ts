import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Public, Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PushSubscriptionService } from './push-subscription.service';
import { PushSenderService } from './push-sender.service';
import { PushDeliveryWorker } from './push-delivery.worker';
import { PwaAdoptionService, AdoptionReport } from './pwa-adoption.service';
import { SubscribeDto, UnsubscribeDto, ReportInstallDto, InstalledUsersQueryDto } from './dto/push.dto';
import { ExportsService } from '../exports/exports.service';
import { ScratchOnlyAllowed } from '../scratch/scratch-only/scratch-only-allowed.decorator';
import { NotificationOutboxService } from '../notifications/notification-outbox.service';

/**
 * Web Push (PWA) API — re-homed onto /v1/push. Auth (JWT) + tenant scope come from
 * @CurrentUser(); a subscription always belongs to the authenticated user+clientId,
 * NEVER to a body-supplied id. Responses are enveloped globally by TransformInterceptor.
 *
 * No @RequirePermission/@Roles: any authenticated user may manage their OWN push
 * subscriptions (the JWT scopes every operation to `sub`).
 */
@Controller('push')
export class PushController {
  constructor(
    private readonly subscriptions: PushSubscriptionService,
    private readonly sender: PushSenderService,
    private readonly worker: PushDeliveryWorker,
    private readonly adoption: PwaAdoptionService,
    private readonly exports: ExportsService,
    // The deferred per-recipient fan-outs (credit-batch confirm) ride THIS existing every-minute scheduler — no new job.
    private readonly outbox?: NotificationOutboxService,
  ) {}

  /**
   * POST /v1/push/installed — installed-PWA beacon. The client fires this when it
   * detects the app is running standalone (home-screen install). Records who has
   * installed, per platform; userId/clientId come from the JWT, never the body.
   */
  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: root-layout InstallBeacon
  @ScratchOnlyAllowed()
  @Post('installed')
  reportInstall(
    @CurrentUser() user: JwtPayload,
    @Body() dto: ReportInstallDto,
  ): Promise<{ ok: true }> {
    return this.adoption.recordInstall(
      user.sub,
      user.clientId,
      dto.platform,
      dto.userAgent ?? null,
    );
  }

  /**
   * GET /v1/push/adoption — PWA adoption stats for the admin "App Adoption" page ("Installed to home screen" =
   * the shared installed-user definition, push/installed-users.ts).
   * Tenant-scoped to the caller's clientId (CLIENT_ADMIN → own tenant; GIFSY_ADMIN →
   * the tenant they've assumed). MIS_USER may read too.
   */
  @Get('adoption')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER')
  // Gifsy staff roles (e.g. Project Manager) reach App Adoption through 'Reporting & Analytics → view' (owner 2026-11-24).
  @RequirePermission('reports:read')
  getAdoption(@CurrentUser() user: JwtPayload): Promise<AdoptionReport> {
    return this.adoption.adoption(user.clientId);
  }

  /**
   * GET /v1/push/adoption/installed-users — "Download installed users (Excel)" on the App Adoption page.
   * One row per INSTALLED user — the shared definition in push/installed-users.ts: a pwa_install row OR ≥1
   * installed-app activity day (user_activity_day.appUsed), each user once — (name, phone, role, outlet, platforms
   * ["Not recorded" when only seen via activity], first install, last seen [date only for those], notifications
   * enabled, status), newest first install first. Optional ?roleGroup=sales|partner|admin and
   * ?since=YYYY-MM-DD (first install on/after, IST). Same roles + SAME tenant scope as GET adoption (the JWT
   * clientId — never cross-tenant). Built by the 'app-installed-users' export kind (always light → streamed
   * instantly); every download writes an EXPORT AuditLog row (phone numbers = personal data).
   */
  @Get('adoption/installed-users')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER')
  // Gifsy staff roles (e.g. Project Manager) reach App Adoption through 'Reporting & Analytics → view' (owner 2026-11-24).
  @RequirePermission('reports:read')
  installedUsers(
    @CurrentUser() user: JwtPayload,
    @Query() q: InstalledUsersQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.exports.respond(res, user, 'app-installed-users', q);
  }

  /**
   * POST /v1/push/drain — Cloud-Scheduler-triggered queue drain.
   *
   * Cloud Run throttles CPU between requests, so the worker's @Interval timer does
   * not fire reliably while the instance is idle. A scheduler pings this endpoint
   * every ~60s; the request itself un-throttles the CPU and we run one drain pass.
   *
   * @Public (Cloud Scheduler carries no JWT) but gated by a shared secret in the
   * `x-drain-secret` header matched against PUSH_DRAIN_SECRET. FAIL-CLOSED: if the
   * env secret is unset the endpoint refuses, so it is never an open trigger. The
   * worst case of a leaked secret is extra drain passes — never data exposure (the body
   * has no user input and reads only QUEUED rows) and never a send burst or a double
   * send: the notification-outbox pass is serialised platform-wide by an advisory lock
   * with a fixed per-pass claim cap, and every row is claimed exactly once.
   */
  @Public()
  @Post('drain')
  async drain(@Headers('x-drain-secret') secret?: string): Promise<{ ok: true }> {
    const expected = process.env.PUSH_DRAIN_SECRET;
    // Fail-closed: no configured secret → never an open trigger. Constant-time compare.
    if (!expected) throw new ForbiddenException('Drain disabled');
    const got = Buffer.from(secret ?? '');
    const want = Buffer.from(expected);
    if (got.length !== want.length || !timingSafeEqual(got, want)) {
      throw new ForbiddenException('Invalid drain secret');
    }
    // Both drains in parallel within the one request (the scheduler's attempt deadline is 30s; the outbox pass stops
    // claiming new rows after its own budget). Each is gated on PUSH_WORKER_ENABLED and never throws.
    await Promise.all([this.worker.drain(), this.outbox?.drain()]);
    return { ok: true };
  }

  /** GET /v1/push/vapid-public-key — the platform-wide VAPID public key (or "" if unset). */
  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: root-layout PushSubscriptionManager (lib/pwa/push.ts)
  @ScratchOnlyAllowed()
  @Get('vapid-public-key')
  getVapidPublicKey(): { publicKey: string } {
    return { publicKey: this.sender.publicKey };
  }

  /** POST /v1/push/subscribe — UPSERT this browser's subscription for the current user. */
  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: root-layout PushSubscriptionManager (lib/pwa/push.ts)
  @ScratchOnlyAllowed()
  @Post('subscribe')
  subscribe(@CurrentUser() user: JwtPayload, @Body() dto: SubscribeDto): Promise<{ id: string }> {
    return this.subscriptions.upsert({
      userId: user.sub,
      clientId: user.clientId,
      endpoint: dto.endpoint,
      p256dh: dto.keys.p256dh,
      auth: dto.keys.auth,
      userAgent: dto.userAgent ?? null,
    });
  }

  /** POST /v1/push/unsubscribe — delete this endpoint's subscription for the current user. */
  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: lib/pwa/push.ts (sign-out)
  @ScratchOnlyAllowed()
  @Post('unsubscribe')
  unsubscribe(
    @CurrentUser() user: JwtPayload,
    @Body() dto: UnsubscribeDto,
  ): Promise<{ success: true }> {
    return this.subscriptions.remove(user.sub, dto.endpoint);
  }
}
