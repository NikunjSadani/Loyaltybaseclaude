import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinPlayModule } from '../play/spin-play.module';
import { SpinClaimsModule } from '../claims/spin-claims.module';

/** Plan §15. */
@Module({
  imports: [SpinPlayModule, SpinClaimsModule],
  controllers: [],
  providers: [SpinFeatureGuard],
})
export class SpinDeliveryModule {}
