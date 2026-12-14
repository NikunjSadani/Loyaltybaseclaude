import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { GifsyProgramTermsController, ProgramTermsController } from './program-terms.controller';
import { ProgramTermsService } from './program-terms.service';

/**
 * Programme Terms & Conditions PDF per tenant (owner request 2026-12-14). Inert for a tenant until a Gifsy admin
 * uploads a document. StorageService is @Global. See platform/docs/plans/PROGRAM-TERMS.md.
 */
@Module({
  imports: [PrismaModule],
  controllers: [GifsyProgramTermsController, ProgramTermsController],
  providers: [ProgramTermsService],
})
export class ProgramTermsModule {}
