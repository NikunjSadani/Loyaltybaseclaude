import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinPlayModule } from '../play/spin-play.module';
import { SpinClaimDetailService } from './claim-detail.service';

/** Plan §15. */
@Module({
  imports: [SpinPlayModule],
  controllers: [],
  providers: [SpinClaimDetailService, SpinFeatureGuard],
  exports: [SpinClaimDetailService],
})
export class SpinClaimsModule {}
