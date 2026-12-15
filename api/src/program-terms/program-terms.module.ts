import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { GifsyProgramTermsController, ProgramTermsController } from './program-terms.controller';
import { ProgramTermsService } from './program-terms.service';

/**
 * Programme Terms & Conditions PDF per tenant (owner request 2026-12-14). Inert for a tenant until a Gifsy admin
 * uploads a document. StorageService is @Global. JwtModule is registered with the same secret as AuthModule (mirrors
 * HelpModule) to mint the signed view token that HelpMediaService verifies on `/api/help/media`.
 * See platform/docs/plans/PROGRAM-TERMS.md.
 */
@Module({
  imports: [
    PrismaModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: config.get('JWT_SECRET') }),
    }),
  ],
  controllers: [GifsyProgramTermsController, ProgramTermsController],
  providers: [ProgramTermsService],
})
export class ProgramTermsModule {}
