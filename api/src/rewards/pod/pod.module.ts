import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../../prisma/prisma.module';
import { PodController, PodPublicController, VendorPodController } from './pod.controller';
import { PodService } from './pod.service';

/**
 * Proof-of-delivery files (owner-approved 2026-11-30, platform-wide). Its own module so it stays independent of the
 * rewards fulfilment code. StorageService + GifsyRoleService come from @Global modules. JwtModule is registered with
 * no default secret — every sign / verify passes JWT_SECRET explicitly (pod.helpers).
 */
@Module({
  imports: [PrismaModule, JwtModule.register({})],
  controllers: [PodController, VendorPodController, PodPublicController],
  providers: [PodService],
  exports: [PodService],
})
export class PodModule {}
