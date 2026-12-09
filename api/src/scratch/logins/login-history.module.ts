import { Module } from '@nestjs/common';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchLoginHistoryController } from './login-history.controller';
import { ScratchLoginHistoryService } from './login-history.service';

/** Scratch cards — Login history (owner 2026-12-09; read-only). PrismaService is global. */
@Module({
  controllers: [ScratchLoginHistoryController],
  providers: [ScratchLoginHistoryService, ScratchFeatureGuard],
})
export class ScratchLoginHistoryModule {}
