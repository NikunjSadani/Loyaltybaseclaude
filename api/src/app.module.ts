import { Module }                   from '@nestjs/common';
import { ConfigModule }             from '@nestjs/config';
import { isFixedOtpAllowed }        from './common/fixed-otp';
import { APP_GUARD, APP_INTERCEPTOR, APP_FILTER } from '@nestjs/core';
import { ThrottlerModule }          from '@nestjs/throttler';
import { ScheduleModule }           from '@nestjs/schedule';
import { LoggerModule }             from 'nestjs-pino';
import { buildLoggerParams }        from './common/logging/logger.config';

import { AppController }  from './app.controller';
import { AppService }     from './app.service';
import { JwtAuthGuard }   from './common/guards/jwt-auth.guard';
import { IdentityThrottlerGuard } from './common/guards/identity-throttler.guard';
import { RolesGuard }     from './common/guards/roles.guard';
import { TenantGuard }    from './common/guards/tenant.guard';
import { ExpectedIdentityGuard } from './common/guards/expected-identity.guard';
import { PermissionGuard } from './common/guards/permission.guard';
import { RbacModule } from './common/rbac/rbac.module';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter }  from './common/filters/all-exceptions.filter';

import { PrismaModule }   from './prisma/prisma.module';
import { StorageModule }  from './storage/storage.module';
import { NotificationsModule } from './notifications/notifications.module';
import { AuthModule }     from './auth/auth.module';
import { TenantModule }   from './tenant/tenant.module';
import { TicketsModule }  from './tickets/tickets.module';
import { WalletModule }   from './wallet/wallet.module';
import { GifsyModule }    from './gifsy/gifsy.module';
import { VisibilityModule } from './visibility/visibility.module';
import { RewardsModule }  from './rewards/rewards.module';
import { GiftCatalogueModule } from './gift-catalogue/gift-catalogue.module';
import { VendorModule } from './vendor/vendor.module';
import { PodModule } from './rewards/pod/pod.module';
import { PartnerModule }  from './partner/partner.module';
import { KycModule }      from './kyc/kyc.module';
import { SalesModule }    from './sales/sales.module';
import { PayoutsModule }  from './payouts/payouts.module';
import { FundModule }     from './fund/fund.module';
import { OffPortalPaymentsModule } from './off-portal-payments/off-portal-payments.module';
import { ReportsModule }  from './reports/reports.module';
import { PaymentsReportModule } from './payments-report/payments-report.module';
import { SchemesModule }  from './schemes/schemes.module';
import { LeaderboardModule } from './leaderboard/leaderboard.module';
import { CreditsModule }  from './credits/credits.module';
import { UtrApplyJobsModule } from './credits/utr-apply-jobs.module';
import { AdminOutletsModule } from './admin-outlets/admin-outlets.module';
import { AdminCoreModule } from './admin-core/admin-core.module';
import { AdminProgramsModule } from './admin-programs/admin-programs.module';
import { TargetsModule }      from './targets/targets.module';
import { PointsEngineModule } from './points-engine/points-engine.module';
import { InvoicesModule }     from './invoices/invoices.module';
import { TdsModule }          from './tds/tds.module';
import { TdsInvoicingModule } from './tds-invoicing/tds-invoicing.module';
import { NotificationTemplatesModule } from './notification-templates/notification-templates.module';
import { PushModule }         from './push/push.module';
import { WhatsappBroadcastsModule } from './whatsapp-broadcasts/whatsapp-broadcasts.module';
import { TenantRoutingModule } from './tenant-routing/tenant-routing.module';
import { OffersModule }       from './offers/offers.module';
import { SalesImportModule }  from './sales-import/sales-import.module';
import { ExportsModule }      from './exports/exports.module';
import { VoucherDispersalModule } from './voucher-dispersal/voucher-dispersal.module';
import { HelpModule }         from './help/help.module';
import { ProgramTermsModule } from './program-terms/program-terms.module';
import { ScratchModule }      from './scratch/scratch.module';
import { ScratchOnlyModule }  from './scratch/scratch-only/scratch-only.module';
import { ScratchOnlyGuard }   from './scratch/scratch-only/scratch-only.guard';
import { SpinModule }         from './spin/spin.module';
// Phase S (S1): World-A domain modules deleted. The real domain (users, partners,
// kyc, outlets, sales, wallet, payouts, schemes/campaigns, targets, admin, visibility,
// leaderboard, notifications) is rebuilt from platform/lib as services in S3/S4.

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Structured logging (Chunk O1) — nestjs-pino. JSON to stdout in prod
    // (Cloud Logging), pretty single-line in dev. Registered near the top so
    // the pino logger is available to feature modules below.
    LoggerModule.forRootAsync({ useFactory: buildLoggerParams }),
    // Background-jobs scaffold — domain cron jobs (notifications worker, points
    // expiry) are re-added as the real domain is ported from platform/lib (S3/S4).
    ScheduleModule.forRoot(),
    // Rate limiting — applied globally; OTP endpoints have tighter limits set
    // directly on the controller with @Throttle({ default: { limit, ttl } }).
    // Default here: 60 requests per minute per route per caller. The caller key is the IDENTITY
    // (IdentityThrottlerGuard): user id for authenticated routes, body phone for the pre-auth OTP
    // routes, IP otherwise — an IP key put every proxied login into one shared bucket.
    ThrottlerModule.forRoot({
      throttlers: [{
        name:  'default',
        ttl:   60_000,  // 1 minute window (ms)
        limit: 60,
      }],
      // Skip ALL rate limiting when FIXED_OTP is honored here (local dev + the E2E harness,
      // whose real-login setup makes several OTP requests per run). Gated by isFixedOtpAllowed
      // (non-prod NODE_ENV, or an explicit ALLOW_FIXED_OTP opt-in; always refused on the prod
      // DB), so throttling can never be disabled on the real production data plane.
      skipIf: () => isFixedOtpAllowed() && !!process.env.FIXED_OTP,
    }),
    PrismaModule,
    RbacModule,
    StorageModule,
    NotificationsModule,
    AuthModule,
    TenantModule,
    TicketsModule,
    WalletModule,
    GifsyModule,
    VisibilityModule,
    RewardsModule,
    GiftCatalogueModule,
    VendorModule,
    PodModule,
    PartnerModule,
    KycModule,
    SalesModule,
    PayoutsModule,
    FundModule,
    OffPortalPaymentsModule,
    ReportsModule,
    PaymentsReportModule,
    SchemesModule,
    LeaderboardModule,
    CreditsModule,
    // Background "Apply UTR Results" (owner 2027-01-01) — run by the sales-import worker (credits/utr-apply-jobs.*).
    UtrApplyJobsModule,
    AdminOutletsModule,
    AdminCoreModule,
    AdminProgramsModule,
    TargetsModule,
    PointsEngineModule,
    InvoicesModule,
    TdsModule,
    TdsInvoicingModule,
    NotificationTemplatesModule,
    PushModule,
    WhatsappBroadcastsModule,
    TenantRoutingModule,
    OffersModule,
    // Help & videos (per-tenant guides; dormant unless features.helpVideos) — platform/docs/plans/HELP-VIDEOS.md.
    HelpModule,
    // Programme T&C PDF per tenant (inert until uploaded) — platform/docs/plans/PROGRAM-TERMS.md.
    ProgramTermsModule,
    // Sales Import (DMS invoice-line file → importer-owned KPI achievements). Dormant: every route
    // 403s unless features.salesImport === true. platform/docs/plans/SALES-IMPORT-PIPELINE-PLAN.md.
    SalesImportModule,
    // Downloads page (heavy report files prepared by the gifsy-exports job) — platform/docs/plans/DOWNLOADS-PAGE.md.
    // @Global: report controllers inject ExportsService.respond(...) without importing it.
    ExportsModule,
    // Voucher Dispersal — platform-level Gifsy admin tool (Excel → Hubble vouchers → WhatsApp). platform/docs/plans/VOUCHER-DISPERSAL.md.
    VoucherDispersalModule,
    // Scratch cards (tenant-scoped; inert unless features.scratchCards) — platform/docs/plans/SCRATCH-CARD-MODULE-DESIGN.md.
    ScratchModule,
    // ⚠️ PLATFORM-WIDE (owner-approved 2026-12-09): the scratch-only brand set read by the global ScratchOnlyGuard below.
    ScratchOnlyModule,
    // Spin the Wheel (tenant-scoped; inert unless features.spinWheel) — platform/docs/plans/SPIN-WHEEL-MODULE-PLAN.md.
    SpinModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Standard response envelope { success, data } / { success, error } — the
    // backend half of the contract lib/api-client.ts expects (replaces api-response.ts).
    { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
    { provide: APP_FILTER,      useClass: AllExceptionsFilter },
    // Rate limiter applied before auth so bots can't enumerate tokens. Identity-keyed (see
    // IdentityThrottlerGuard) — it only computes the bucket key; it never changes an auth outcome.
    { provide: APP_GUARD, useClass: IdentityThrottlerGuard },
    // Apply JWT auth globally — use @Public() to opt out
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // ⚠️ PLATFORM-WIDE (owner-approved 2026-12-12): a write carrying x-expected-user / x-expected-tenant (stamped by
    // the web app with the identity the PAGE was loaded with) that no longer matches the verified token → 409
    // SESSION_IDENTITY_CHANGED. Absent headers / reads / @Public / /auth/* are never checked. Runs right after JWT
    // (req.user is set) and before Roles, so a stale tab of another role sees "reload", not a misleading 403.
    { provide: APP_GUARD, useClass: ExpectedIdentityGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // Tenant chokepoint (S5): after JWT (so req.user exists), asserts a tenant is
    // resolved on every authenticated request + stamps req.tenantId. Defense-in-depth;
    // DB-level isolation (RLS / Prisma auto-scope) is Gap #23 → P8.6.
    { provide: APP_GUARD, useClass: TenantGuard },
    // ⚠️ PLATFORM-WIDE (owner-approved 2026-12-09): a scratch-only brand's own (non-Gifsy) staff may call only the
    // scratch module + the shared handlers on its pinned allow-list, else 403 SCRATCH_ONLY_BLOCKED. Every other brand passes.
    // Spin the Wheel (§14.6): also the wheel module when that brand has it on; a wheel-only brand gets the wheel instead.
    { provide: APP_GUARD, useClass: ScratchOnlyGuard },
    // RBAC permission enforcement — flag-gated, no-op unless @RequirePermission + flags on
    { provide: APP_GUARD, useClass: PermissionGuard },
    // RBAC Option-X — GifsyRoleService (resolves a GIFSY_STAFF user's GifsyRole permissions,
    // injected by PermissionGuard AND GifsyRolesService) is provided by the @Global RbacModule
    // above, so it is one shared singleton available to both. (Providing it here instead left
    // it invisible to GifsyModule's providers → the container failed to boot.)
  ],
})
export class AppModule {}
