/**
 * The prefix outlet links start with (SCRATCH-CARD-MODULE-DESIGN.md §8.1): `<tenant host>/sc/`.
 * Host = the tenant's PRIMARY ClientDomain (fallback `<slug>.gifsy.in`), resolved with the SAME environment rules as
 * every other tenant link (tickets/ticket-link.ts: prod = primary, staging = `uat-` host, local = caller origin) —
 * prod `https://pladisindia.gifsy.in/sc/`, staging `https://uat-pladisindia.gifsy.in/sc/`.
 * Switch-on refuses when this ≠ settings.sms.link.registeredUrlPrefix. W5's messenger builds `${prefix}${token}` with it.
 */
import type { PrismaService } from '../../prisma/prisma.service';
import { pickTenantDomain, tenantPortalLink } from '../../tickets/ticket-link';

type Env = Record<string, string | undefined>;

export function scratchLinkPrefix(
  domainRows: { domain: string; isPrimary: boolean }[],
  clientId: string,
  callerOrigin: string,
  env: Env = process.env,
): { prefix: string; note: string | null } {
  const picked = pickTenantDomain(domainRows, clientId, env);
  const prefix = tenantPortalLink({ callerOrigin, tenantPrimaryDomain: picked.domain, clientId, path: '/sc/', env });
  return { prefix, note: picked.note };
}

export async function loadScratchLinkPrefix(
  prisma: Pick<PrismaService, 'clientDomain'>,
  clientId: string,
  callerOrigin: string,
): Promise<{ prefix: string; note: string | null }> {
  const rows = await prisma.clientDomain.findMany({ where: { clientId }, select: { domain: true, isPrimary: true } });
  return scratchLinkPrefix(Array.isArray(rows) ? rows : [], clientId, callerOrigin);
}
