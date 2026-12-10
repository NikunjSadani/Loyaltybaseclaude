import { Global, Module } from '@nestjs/common';
import { ScratchOnlyClientsService } from './scratch-only-clients.service';

/**
 * @Global so the APP_GUARD ScratchOnlyGuard (AppModule) and GifsyService (invalidate on a features save) share ONE
 * ScratchOnlyClientsService per instance. PrismaService comes from its own @Global module. ⚠️ PLATFORM-WIDE (2026-12-09).
 */
@Global()
@Module({
  providers: [ScratchOnlyClientsService],
  exports: [ScratchOnlyClientsService],
})
export class ScratchOnlyModule {}
