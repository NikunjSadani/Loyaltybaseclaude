import { Module } from '@nestjs/common';
import { ScratchPublicController } from './scratch-public.controller';
import { ScratchPublicService } from './scratch-public.service';

/**
 * Scratch cards — Public outlet microsite API, /v1/public/scratch (W6, SCRATCH-CARD-MODULE-DESIGN.md §5.3).
 * PrismaService is global. No ScratchFeatureGuard here: there is no session; the service applies the tenant flag
 * (uncached) as part of the live predicate on every call.
 */
@Module({
  controllers: [ScratchPublicController],
  providers: [ScratchPublicService],
  exports: [ScratchPublicService],
})
export class ScratchPublicModule {}
