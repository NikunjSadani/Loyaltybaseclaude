import { Module } from '@nestjs/common';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinSetupController } from './spin-setup.controller';
import { SpinSetupService } from './spin-setup.service';

/** Wheel campaign setup. PrismaService and StorageService come from their @Global modules. */
@Module({
  controllers: [SpinSetupController],
  providers: [SpinSetupService, SpinFeatureGuard],
})
export class SpinSetupModule {}
