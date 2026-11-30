import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchSetupController } from './scratch-setup.controller';
import { ScratchSetupService } from './scratch-setup.service';

/**
 * Scratch cards — Campaign / club / band setup + switch (W1, GIFSY_ADMIN only — SCRATCH-CARD-MODULE-DESIGN.md §5.1).
 * Card creation (M7, W3), outlet upload (W2), zones + test-message are separate work packages.
 */
@Module({
  controllers: [ScratchSetupController],
  providers: [ScratchSetupService, ScratchFeatureGuard],
  exports: [ScratchSetupService],
})
export class ScratchSetupModule {}
