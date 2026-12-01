import { scratchLinkPrefix } from './link-prefix';

const rows = [{ domain: 'pladisindia.gifsy.in', isPrimary: true }];

describe('scratchLinkPrefix (§8.1) — the outlet link host, same environment rules as tenantPortalLink', () => {
  it('production: the primary domain', () => {
    expect(scratchLinkPrefix(rows, 'pladisindia', 'http://x', { TENANT_LINK_ENV: 'production' }).prefix).toBe('https://pladisindia.gifsy.in/sc/');
  });
  it('production without a primary domain: <slug>.gifsy.in, with a note', () => {
    const r = scratchLinkPrefix([], 'pladisindia', 'http://x', { TENANT_LINK_ENV: 'production' });
    expect(r.prefix).toBe('https://pladisindia.gifsy.in/sc/');
    expect(r.note).toMatch(/no primary domain/);
  });
  it('staging: the uat- host', () => {
    expect(scratchLinkPrefix(rows, 'pladisindia', 'http://x', { TENANT_LINK_ENV: 'staging' }).prefix).toBe('https://uat-pladisindia.gifsy.in/sc/');
  });
  it('local: the caller origin', () => {
    expect(scratchLinkPrefix(rows, 'pladisindia', 'http://localhost:3000', { TENANT_LINK_ENV: 'local' }).prefix).toBe('http://localhost:3000/sc/');
  });
});
