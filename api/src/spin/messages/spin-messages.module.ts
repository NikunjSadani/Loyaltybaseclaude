import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinPlayModule } from '../play/spin-play.module';

/** Plan §15. */
@Module({
  imports: [SpinPlayModule],
  controllers: [],
  providers: [SpinFeatureGuard],
})
export class SpinMessagesModule {}
