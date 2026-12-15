import { Module } from '@nestjs/common';
import { ScratchSetupModule } from './setup/scratch-setup.module';
import { ScratchOutletsModule } from './outlets/scratch-outlets.module';
import { ScratchDrawModule } from './draw/scratch-draw.module';
import { ScratchAllocationModule } from './allocation/scratch-allocation.module';
import { ScratchRedeemModule } from './redeem/scratch-redeem.module';
import { ScratchPublicModule } from './public/scratch-public.module';
import { ScratchApprovalsModule } from './approvals/scratch-approvals.module';
import { ScratchPayoutsModule } from './payouts/scratch-payouts.module';
import { ScratchReportsModule } from './reports/scratch-reports.module';
import { ScratchTdsModule } from './tds/scratch-tds.module';
import { ScratchCardHistoryModule } from './history/card-history.module';
import { ScratchLoginHistoryModule } from './logins/login-history.module';
import { ScratchLandingController } from './landing.controller';
import { ScratchRedemptionAdminModule } from './redemptions-admin/redemption-admin.module';

/**
 * Scratch-card module (TENANT-SCOPED) — platform/docs/plans/SCRATCH-CARD-MODULE-DESIGN.md.
 * Inert unless the tenant's `features.scratchCards` flag is ON (staff routes 404, public links CLOSED).
 * F1 skeleton: the sub-modules carry no routes yet; each work package (W1–W7, B1–B5) fills its own folder.
 */
@Module({
  imports: [
    ScratchSetupModule,
    ScratchOutletsModule,
    ScratchDrawModule,
    ScratchAllocationModule,
    ScratchRedeemModule,
    ScratchPublicModule,
    ScratchApprovalsModule,
    ScratchPayoutsModule,
    ScratchReportsModule,
    ScratchTdsModule,
    ScratchCardHistoryModule,
    ScratchLoginHistoryModule,
    ScratchRedemptionAdminModule,
  ],
  // §5.0 landing (every staff role, NOT behind ScratchFeatureGuard). Sub-module controllers apply
  // @UseGuards(ScratchFeatureGuard) and list it in their own module's providers (PrismaService is global).
  controllers: [ScratchLandingController],
})
export class ScratchModule {}
