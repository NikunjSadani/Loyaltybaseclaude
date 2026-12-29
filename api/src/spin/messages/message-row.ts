import type { PrismaService } from '../../prisma/prisma.service';

/** One outlet message as Gifsy sees it (plan §15). Used by the message list and by the claim detail. */
export async function claimMessages(prisma: Pick<PrismaService, 'spinMessage'>, clientId: string, winId: string): Promise<Record<string, unknown>[]> {
  return prisma.spinMessage.findMany({ where: { clientId, winId }, orderBy: { createdAt: 'asc' }, select: { id: true } });
}
