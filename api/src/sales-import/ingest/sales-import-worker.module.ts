import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { StorageModule } from '../../storage/storage.module';
import { TenantModule } from '../../tenant/tenant.module';
import { RbacModule } from '../../common/rbac/rbac.module';
import { MessageDeliveryStatusService } from '../../notifications/message-delivery-status.service';
import { Msg91Service } from '../../notifications/msg91.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationOutboxService } from '../../notifications/notification-outbox.service';
import { SalesNotificationsService } from '../../notifications/sales-notifications.service';
import { UtrApplyJobsWorkerModule } from '../../credits/utr-apply-jobs.module';
import { SalesImportIngestModule } from './sales-import-ingest.module';
import { SalesImportKpiModule } from '../kpi/sales-import-kpi.module';

/**
 * The exported providers of the @Global NotificationsModule WITHOUT its HTTP controllers or its retention @Interval
 * worker (mirror of ExportsWorkerNotificationsModule), plus the notification OUTBOX — CreditsService (background UTR
 * apply, 2027-01-01) needs them injected. Constructing them makes no DB / network call. Nothing is SENT from the
 * worker: the UTR apply writes its payout-credited messages as outbox rows; the API's push-drain sends them.
 */
@Global()
@Module({
  providers: [NotificationsService, SalesNotificationsService, Msg91Service, MessageDeliveryStatusService, NotificationOutboxService],
  exports: [NotificationsService, SalesNotificationsService, Msg91Service, MessageDeliveryStatusService, NotificationOutboxService],
})
export class SalesWorkerNotificationsModule {}

/**
 * Minimal Nest application context for the Cloud Run JOB `gifsy-sales-import[-staging]` (plan D-4,
 * task I-7). Deliberately does NOT import AppModule: no HTTP server, no global guards, no cron jobs
 * (no ScheduleModule.forRoot — @Interval workers of pulled-in modules are inert).
 * OWNER: Lane I.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    StorageModule,
    TenantModule,
    SalesImportIngestModule,
    // Background Apply / Recalculate jobs (2026-11-18): SalesApplyJobsService + SalesApplyService and their deps.
    SalesImportKpiModule,
    // Background "Apply UTR Results" (2027-01-01): UtrApplyJobsService + CreditsService and their deps.
    RbacModule,
    SalesWorkerNotificationsModule,
    UtrApplyJobsWorkerModule,
  ],
})
export class SalesImportWorkerModule {}
