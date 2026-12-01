import { createHash } from 'node:crypto';
import { hashLinkToken, isLinkTokenShaped, mintLinkToken } from './link-token';

describe('scratch link token (§8.1)', () => {
  it('mints a 128-bit token as 22-char base64url and hashes it with SHA-256 hex', () => {
    const t = mintLinkToken();
    expect(t.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Buffer.from(t.token, 'base64url')).toHaveLength(16);
    expect(t.hash).toBe(createHash('sha256').update(t.token).digest('hex'));
    expect(hashLinkToken(t.token)).toBe(t.hash);
  });

  it('two mints never collide (sanity)', () => {
    const seen = new Set(Array.from({ length: 200 }, () => mintLinkToken().token));
    expect(seen.size).toBe(200);
  });

  it('rejects anything not shaped like a token (no DB lookup for junk)', () => {
    expect(isLinkTokenShaped(mintLinkToken().token)).toBe(true);
    for (const bad of ['', 'abc', 'a'.repeat(23), 'a'.repeat(21) + '/', 'a'.repeat(21) + '=', null, undefined, 42]) {
      expect(isLinkTokenShaped(bad as unknown as string)).toBe(false);
    }
  });
});
