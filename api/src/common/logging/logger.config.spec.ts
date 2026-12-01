import { buildLoggerParams } from './logger.config';

/**
 * Security-critical: the pino req serializer must never let a secret reach the logs.
 * pino-http's DEFAULT req serializer logs req.url (with query string), req.query and
 * req.params — any of which can carry a token/OTP (e.g. the KYC doc-view JWT in
 * ?token=...). We project the request to method + PATH ONLY and drop query/params/headers.
 */
describe('logger.config redaction', () => {
  const params = () => buildLoggerParams().pinoHttp as any;

  it('req serializer strips the query string and omits query/params/headers', () => {
    const out = params().serializers.req({
      id: 'r1',
      method: 'GET',
      url: '/v1/kyc/documents/view?token=SECRET_JWT&x=1',
      query: { token: 'SECRET_JWT' },
      params: { token: 'SECRET_JWT' },
      headers: { 'user-agent': 'UA', authorization: 'Bearer SECRET_BEARER' },
    });
    expect(out.url).toBe('/v1/kyc/documents/view'); // query stripped
    expect(out.method).toBe('GET');
    expect(out.id).toBe('r1');
    expect(out.userAgent).toBe('UA');
    // No secret-bearing fields survive.
    expect('query' in out).toBe(false);
    expect('params' in out).toBe(false);
    expect('headers' in out).toBe(false);
    expect(JSON.stringify(out)).not.toContain('SECRET_JWT');
    expect(JSON.stringify(out)).not.toContain('SECRET_BEARER');
  });

  it('req serializer tolerates a non-string url and a missing user-agent', () => {
    const out = params().serializers.req({ id: 'r2', method: 'GET', url: undefined, headers: {} });
    expect(out.url).toBe('');
    expect(out.userAgent).toBeUndefined();
  });

  it('redacts Set-Cookie (the default res serializer still logs response headers)', () => {
    expect(params().redact.paths).toContain('res.headers["set-cookie"]');
    expect(params().redact.censor).toBe('[REDACTED]');
  });

  it('does not rely on single-level `*.token` wildcards (they gave a false sense of coverage)', () => {
    expect(params().redact.paths).not.toContain('*.token');
    expect(params().redact.paths).not.toContain('*.otp');
  });

  it('autoLogging ignores /health and /health/ready even with a query string', () => {
    const ignore = params().autoLogging.ignore;
    expect(ignore({ url: '/health' })).toBe(true);
    expect(ignore({ url: '/health/ready?x=1' })).toBe(true);
    expect(ignore({ url: '/v1/anything' })).toBe(false);
  });

  it('genReqId does not throw on an array-valued trace header and echoes x-request-id', () => {
    const res: any = { setHeader: jest.fn() };
    const id = params().genReqId(
      { headers: { 'x-cloud-trace-context': ['a/b', 'c/d'] } } as any,
      res,
    );
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);
    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', id);
  });

  it('customProps yields nulls for an unauthenticated (@Public) request', () => {
    const props = params().customProps({ headers: {} } as any);
    expect(props).toEqual({ tenantId: null, userId: null, role: null });
  });

  // ⚠️ PLATFORM-WIDE (owner-approved 2026-11-30): the scratch outlet link token is the sole authority for the
  // public outlet page, and it sits in the PATH — so the serializer masks that one segment. Every other path is
  // logged byte-for-byte as before.
  describe('scratch link-token masking', () => {
    const { createHash } = require('crypto');
    const ser = (url: string) => params().serializers.req({ id: 'r', method: 'GET', url, headers: {} }).url;
    const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';
    const tag = `[token:${createHash('sha256').update(TOKEN).digest('hex').slice(0, 6)}]`;

    it('masks /v1/public/scratch/<token> and every sub-path, keeping the rest of the path', () => {
      expect(ser(`/v1/public/scratch/${TOKEN}`)).toBe(`/v1/public/scratch/${tag}`);
      expect(ser(`/v1/public/scratch/${TOKEN}/reveal`)).toBe(`/v1/public/scratch/${tag}/reveal`);
      expect(ser(`/v1/public/scratch/${TOKEN}/opened?x=1`)).toBe(`/v1/public/scratch/${tag}/opened`);
      expect(ser(`/sc/${TOKEN}`)).toBe(`/sc/${tag}`);
      expect(ser(`/api/public/scratch/${TOKEN}/upi`)).toBe(`/api/public/scratch/${tag}/upi`);
      expect(JSON.stringify(params().serializers.req({ id: 'r', method: 'POST', url: `/v1/public/scratch/${TOKEN}/upi`, headers: {} }))).not.toContain(TOKEN);
    });

    it('a junk segment is masked too (never logged raw) — same 6-char tag scheme', () => {
      expect(ser('/v1/public/scratch/not-a-token')).toMatch(/^\/v1\/public\/scratch\/\[token:[0-9a-f]{6}\]$/);
    });

    it('REGRESSION: every other path is logged exactly as before', () => {
      for (const url of [
        '/v1/scratch/campaigns/c1/redeem',
        '/v1/scratch/redemptions/r1/resend',
        '/v1/scratch/me',
        '/v1/public/branding-assets',
        '/v1/public/scratch',
        '/v1/public/scratch/',
        '/v1/kyc/documents/view',
        '/v1/disc/abc',
        '/v1/scratchsc/x',
        '/v1/auth/send-otp',
        '/health',
        '/',
        '',
      ]) {
        expect(ser(url)).toBe(url);
      }
    });
  });
});
