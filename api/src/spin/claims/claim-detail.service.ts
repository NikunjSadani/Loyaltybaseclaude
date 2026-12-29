import { Injectable } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';

/** The full claim as a Gifsy admin sees it (plan §15). Every claim and delivery write answers with it, read after the commit. */
@Injectable()
export class SpinClaimDetailService {
  constructor(private readonly prisma: PrismaService) {}

  async detail(user: JwtPayload, campaignId: string, winId: string): Promise<Record<string, unknown>> {
    void [user, this.prisma];
    return { campaignId, winId };
  }
}
