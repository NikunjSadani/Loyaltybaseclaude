import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinPanPhotoService } from './spin-pan-photo.service';
import { SpinResultsController } from './spin-results.controller';
import { SpinResultsService } from './spin-results.service';

/** Wheel results for staff. PrismaService, StorageService and ConfigService are global; every sign / verify passes its secret. */
@Module({
  imports: [JwtModule.register({})],
  controllers: [SpinResultsController],
  providers: [SpinFeatureGuard, SpinResultsService, SpinPanPhotoService],
})
export class SpinResultsModule {}
