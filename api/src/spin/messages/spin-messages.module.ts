import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinPlayModule } from '../play/spin-play.module';
import { SpinHistoryService } from './spin-history.service';
import { SpinHistoryController, SpinMessagesController } from './spin-messages.controller';
import { SpinMessagesService } from './spin-messages.service';

/** Plan §15. */
@Module({
  imports: [SpinPlayModule],
  controllers: [SpinMessagesController, SpinHistoryController],
  providers: [SpinMessagesService, SpinHistoryService, SpinFeatureGuard],
})
export class SpinMessagesModule {}
