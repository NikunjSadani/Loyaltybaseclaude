import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinPlayModule } from '../play/spin-play.module';
import { SpinClaimsModule } from '../claims/spin-claims.module';
import { SpinDeliveryController } from './spin-delivery.controller';
import { SpinDeliveryUploadService } from './spin-delivery-upload.service';
import { SpinDeliveryService } from './spin-delivery.service';

/** Sending gifts (plan §15). Prisma and Storage are global modules. */
@Module({
  imports: [SpinPlayModule, SpinClaimsModule],
  controllers: [SpinDeliveryController],
  providers: [SpinDeliveryService, SpinDeliveryUploadService, SpinFeatureGuard],
})
export class SpinDeliveryModule {}
