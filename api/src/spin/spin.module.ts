import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from './access/spin-feature.guard';
import { SpinClaimsModule } from './claims/spin-claims.module';
import { SpinDeliveryModule } from './delivery/spin-delivery.module';
import { SpinListModule } from './list/spin-list.module';
import { SpinMessagesModule } from './messages/spin-messages.module';
import { SpinPlayModule } from './play/spin-play.module';
import { SpinResultsModule } from './results/spin-results.module';
import { SpinSetupModule } from './setup/spin-setup.module';

/**
 * Spin the Wheel (SPIN-WHEEL-MODULE-PLAN.md) — tenant-scoped; inert unless `features.spinWheel` is on. This is the shell:
 * each wheel sub-module (setup, claims, reports, public pages …) is added to `imports`.
 *
 * ⚠️ Every controller reachable from here counts as a WHEEL route for the platform-wide ScratchOnlyGuard (wheel-only
 * clients, and scratch-only clients with the wheel on, may call it), so:
 *   - every controller path must start with `spin/` or `public/spin/`; never import a module that has other controllers;
 *   - every controller that needs a login uses SpinFeatureGuard and explicit @Roles; zonal admins only via @SpinZonalRead.
 * access/spin-roles.pin.spec.ts checks all of this.
 */
@Module({
  imports: [SpinSetupModule, SpinListModule, SpinPlayModule, SpinResultsModule, SpinClaimsModule, SpinDeliveryModule, SpinMessagesModule],
  providers: [SpinFeatureGuard],
  exports: [SpinFeatureGuard],
})
export class SpinModule {}
