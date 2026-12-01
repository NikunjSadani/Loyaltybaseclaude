import { escapeHtml, linkEnvironment, pickTenantDomain, ticketEmailLink, ticketPath } from './ticket-link';

// The environment comes from SERVER config, never from the caller's host.
const STAGING = { NODE_ENV: 'production', K_SERVICE: 'gifsy-api-staging', DATABASE_URL: 'postgresql://u:p@10.0.0.3:5432/gifsy_staging' };
const PROD = { NODE_ENV: 'production', K_SERVICE: 'gifsy-api', DATABASE_URL: 'postgresql://u:p@10.0.0.3:5432/gifsy_prod' };
const LOCAL = { NODE_ENV: 'development' };

describe('linkEnvironment', () => {
  it('explicit TENANT_LINK_ENV wins', () => {
    expect(linkEnvironment({ ...PROD, TENANT_LINK_ENV: 'staging' })).toBe('staging');
  });
  it('Cloud Run service name decides (staging vs prod)', () => {
    expect(linkEnvironment(STAGING)).toBe('staging');
    expect(linkEnvironment(PROD)).toBe('production');
  });
  it('a Cloud Run JOB (CLOUD_RUN_JOB, no K_SERVICE) decides like a service — the staging Downloads worker links uat- hosts', () => {
    // The staging exports job: NODE_ENV=production, no K_SERVICE, a DATABASE_URL that need not name gifsy_staging
    // (e.g. a socket / pooler URL) — before 2026-12-01 this fell through to NODE_ENV and produced PROD links.
    const stagingJob = { NODE_ENV: 'production', CLOUD_RUN_JOB: 'gifsy-exports-staging', DATABASE_URL: 'postgresql://u:p@/db?host=/cloudsql/x' };
    expect(linkEnvironment(stagingJob)).toBe('staging');
    expect(linkEnvironment({ ...stagingJob, CLOUD_RUN_JOB: 'gifsy-sales-import-staging' })).toBe('staging');
    expect(linkEnvironment({ ...stagingJob, CLOUD_RUN_JOB: 'gifsy-exports' })).toBe('production');
    // The DATABASE NAME outranks a job's name: an ad-hoc job without "staging" in its name on gifsy_staging → staging.
    expect(linkEnvironment({ NODE_ENV: 'production', CLOUD_RUN_JOB: 'bajaj-backfill', DATABASE_URL: 'postgresql://x/gifsy_staging' })).toBe('staging');
    expect(linkEnvironment({ NODE_ENV: 'production', CLOUD_RUN_JOB: 'gifsy-exports-staging', DATABASE_URL: 'postgresql://x/gifsy_prod' })).toBe('production');
    // K_SERVICE still wins when both are present; TENANT_LINK_ENV still wins over both.
    expect(linkEnvironment({ ...stagingJob, K_SERVICE: 'gifsy-api' })).toBe('production');
    expect(linkEnvironment({ ...stagingJob, TENANT_LINK_ENV: 'production' })).toBe('production');
    expect(ticketEmailLink({ clientId: 'bajaj', ticketId: 't', env: stagingJob, callerOrigin: 'https://x', tenantPrimaryDomain: 'bajaj.gifsy.in' }))
      .toBe('https://uat-bajaj.gifsy.in/admin/tickets?ticket=t');
  });
  it('falls back to the database name, then NODE_ENV', () => {
    expect(linkEnvironment({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://x/gifsy_staging?schema=public' })).toBe('staging');
    expect(linkEnvironment({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://x/gifsy_prod' })).toBe('production');
    expect(linkEnvironment(LOCAL)).toBe('local');
    expect(linkEnvironment({ NODE_ENV: 'production' })).toBe('production');
  });
});

describe('ticketEmailLink', () => {
  const base = { clientId: 'bajaj', ticketId: 't 1' };

  it('prod → tenant primary domain (else slug host), whatever the caller host', () => {
    expect(ticketEmailLink({ ...base, env: PROD, callerOrigin: 'https://app.gifsy.in', tenantPrimaryDomain: 'bajajloyalty.gifsy.in' }))
      .toBe('https://bajajloyalty.gifsy.in/admin/tickets?ticket=t%201');
    expect(ticketEmailLink({ ...base, env: PROD, callerOrigin: 'https://uat-app.gifsy.in' }))
      .toBe('https://bajaj.gifsy.in/admin/tickets?ticket=t%201');
  });

  it('staging config ALWAYS links uat- hosts — even from a localhost or *.run.app origin with NODE_ENV=production', () => {
    for (const callerOrigin of ['https://localhost', 'http://localhost:4000', 'https://gifsy-api-staging-4d4n5mc6yq-el.a.run.app', 'https://app.gifsy.in', 'not a url']) {
      expect(ticketEmailLink({ ...base, env: STAGING, callerOrigin, tenantPrimaryDomain: 'bajajloyalty.gifsy.in' }))
        .toBe('https://uat-bajajloyalty.gifsy.in/admin/tickets?ticket=t%201');
    }
  });

  it('staging: slug fallback, no double prefix, custom domain → slug host staging form', () => {
    expect(ticketEmailLink({ ...base, env: STAGING, callerOrigin: 'x' })).toBe('https://uat-bajaj.gifsy.in/admin/tickets?ticket=t%201');
    expect(ticketEmailLink({ ...base, env: STAGING, callerOrigin: 'x', tenantPrimaryDomain: 'uat-x.gifsy.in' }))
      .toBe('https://uat-x.gifsy.in/admin/tickets?ticket=t%201');
    expect(ticketEmailLink({ ...base, env: STAGING, callerOrigin: 'x', tenantPrimaryDomain: 'rewards.client.com' }))
      .toBe('https://uat-bajaj.gifsy.in/admin/tickets?ticket=t%201');
  });

  it('prod config never links staging even when the caller is on a uat host or localhost', () => {
    expect(ticketEmailLink({ ...base, env: PROD, callerOrigin: 'https://localhost' })).toBe('https://bajaj.gifsy.in/admin/tickets?ticket=t%201');
  });

  it('local dev uses the caller origin (or localhost:3000)', () => {
    expect(ticketEmailLink({ ...base, env: LOCAL, callerOrigin: 'http://localhost:3000' })).toBe('http://localhost:3000/admin/tickets?ticket=t%201');
    expect(ticketEmailLink({ ...base, env: LOCAL, callerOrigin: 'not a url' })).toBe('http://localhost:3000/admin/tickets?ticket=t%201');
  });

  it('path + escaping helpers', () => {
    expect(ticketPath('abc')).toBe('/admin/tickets?ticket=abc');
    expect(escapeHtml(`<a href="x">'&`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  });
});

describe('pickTenantDomain (strict primary; never a staging host in prod)', () => {
  it('uses only the row flagged primary', () => {
    expect(pickTenantDomain([{ domain: 'a.gifsy.in', isPrimary: false }, { domain: 'b.gifsy.in', isPrimary: true }], 'bajaj', PROD))
      .toEqual({ domain: 'b.gifsy.in', note: null });
  });
  it('no primary → null + a note (never the alphabetically-first row, e.g. a uat- domain)', () => {
    const r = pickTenantDomain([{ domain: 'uat-bajajloyalty.gifsy.in', isPrimary: false }], 'bajaj', PROD);
    expect(r.domain).toBeNull();
    expect(r.note).toMatch(/no primary domain.*bajaj\.gifsy\.in/);
  });
  it('prod refuses a staging-looking primary; staging accepts it', () => {
    const rows = [{ domain: 'uat-bajajloyalty.gifsy.in', isPrimary: true }];
    expect(pickTenantDomain(rows, 'bajaj', PROD)).toMatchObject({ domain: null, note: expect.stringMatching(/looks like a staging host/) });
    expect(pickTenantDomain(rows, 'bajaj', STAGING)).toEqual({ domain: 'uat-bajajloyalty.gifsy.in', note: null });
  });
});
