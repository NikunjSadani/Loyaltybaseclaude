import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinListUploadService } from './spin-list-upload.service';
import { SpinListController } from './spin-list.controller';
import { SpinListService } from './spin-list.service';

/** The wheel's outlet list. PrismaService comes from its @Global module. */
@Module({
  controllers: [SpinListController],
  providers: [SpinListService, SpinListUploadService, SpinFeatureGuard],
})
export class SpinListModule {}
