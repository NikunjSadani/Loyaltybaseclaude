import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinLinkController, SpinSessionGuard } from './spin-link.controller';
import { SpinLinkService } from './spin-link.service';
import { SpinMessengerService } from './spin-messenger.service';
import { SpinPanService } from './spin-pan.service';
import { SpinPlayService } from './spin-play.service';
import { SpinPortalController } from './spin-portal.controller';
import { SpinPortalService } from './spin-portal.service';
import { SpinPublicImageController } from './spin-public-image.controller';
import { SpinRateLimitService } from './spin-rate-limit.service';

/**
 * Spin-the-Wheel, outlet side: link door, portal door, spin, gift, claim. Prisma, Storage and Notifications are global
 * modules. Import nothing with controllers here (see spin.module.ts).
 */
@Module({
  controllers: [SpinLinkController, SpinPublicImageController, SpinPortalController],
  providers: [SpinLinkService, SpinPortalService, SpinPlayService, SpinPanService, SpinMessengerService, SpinRateLimitService, SpinSessionGuard, SpinFeatureGuard],
  /** Used by the staff modules claims/, delivery/ and messages/. */
  exports: [SpinMessengerService, SpinPanService],
})
export class SpinPlayModule {}
