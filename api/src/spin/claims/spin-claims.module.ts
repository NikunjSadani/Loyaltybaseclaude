import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinPlayModule } from '../play/spin-play.module';
import { SpinClaimDetailService } from './claim-detail.service';
import { SpinClaimFilesService } from './claim-files.service';
import { SpinClaimsController } from './spin-claims.controller';
import { SpinClaimsService } from './spin-claims.service';

/** Plan §15. Exports what delivery/ answers with, and its store for proof files. */
@Module({
  imports: [SpinPlayModule, JwtModule.register({})],
  controllers: [SpinClaimsController],
  providers: [SpinClaimDetailService, SpinClaimFilesService, SpinClaimsService, SpinFeatureGuard],
  exports: [SpinClaimDetailService, SpinClaimFilesService],
})
export class SpinClaimsModule {}
