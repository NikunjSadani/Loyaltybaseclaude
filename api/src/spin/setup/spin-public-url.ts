/**
 * Spin-the-Wheel — the full link outlets open, https://<client address>/spin/<code>. The address follows the ONE rule of every
 * other client link (tickets/ticket-link.ts): the one marked primary. Null when none is, and on a developer's machine, which
 * has no address that outlets could open.
 */
import { linkEnvironment, pickTenantDomain, tenantPortalLink } from '../../tickets/ticket-link';

type Env = Record<string, string | undefined>;

export function spinPublicUrl(domains: { domain: string; isPrimary: boolean }[], clientId: string, code: string, env: Env = process.env): string | null {
  if (linkEnvironment(env) === 'local' || !domains.some((d) => d.isPrimary)) return null;
  const { domain } = pickTenantDomain(domains, clientId, env);
  return tenantPortalLink({ callerOrigin: '', tenantPrimaryDomain: domain, clientId, path: '/spin/' + encodeURIComponent(code), env });
}
