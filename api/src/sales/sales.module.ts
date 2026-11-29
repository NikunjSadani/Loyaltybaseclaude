import { Module } from '@nestjs/common';
import { SalesController } from './sales.controller';
import { SalesService } from './sales.service';
import { SalesBannersService } from './sales-banners.service';
import { PrismaModule } from '../prisma/prisma.module';
// VisibilityGuideService (exported) — /sales/me's cached `visibilityGuideEnabled` hint. VisibilityModule imports only
// PrismaModule, so there is no cycle; the guide service (and its 60 s cache) is the same singleton instance.
import { VisibilityModule } from '../visibility/visibility.module';

@Module({
  imports: [PrismaModule, VisibilityModule],
  controllers: [SalesController],
  providers: [SalesService, SalesBannersService],
})
export class SalesModule {}
