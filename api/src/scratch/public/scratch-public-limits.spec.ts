/**
 * trustedClientIp — edge-secret mismatch visibility (2026-12-01). A mismatched EDGE_SECRET between the Cloudflare
 * worker and the API silently leaves per-IP limits off; it must be logged ONCE per process, never per request, and
 * never print either secret value.
 */
import { Logger } from '@nestjs/common';
import { __resetEdgeTrustWarningsForTests, trustedClientIp } from './scratch-public-limits';
import { ScratchPublicService } from './scratch-public.service';

// Random-looking like real secrets (the leak check below scans every 4-char slice of each in the log text).
const SECRET = 'Zq7#Lk9!mP2$Vt5^';
const WORKER_SECRET = 'Xw4%Rt8^nB6&Hy3*';
const env = { EDGE_SECRET: SECRET } as NodeJS.ProcessEnv;

describe('trustedClientIp — edge-secret mismatch warnings', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    __resetEdgeTrustWarningsForTests();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const loggedText = () => warn.mock.calls.map((c) => String(c[0])).join('\n');

  it('matching secret + client IP ⇒ limits on (IP returned), no warning', () => {
    for (let i = 0; i < 3; i++) {
      expect(trustedClientIp({ 'x-edge-secret': SECRET, 'x-edge-client-ip': '203.0.113.9' }, env)).toBe('203.0.113.9');
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('mismatched x-edge-secret ⇒ limits off (null) and ONE warning across many requests, naming the problem', () => {
    for (let i = 0; i < 5; i++) {
      expect(trustedClientIp({ 'x-edge-secret': WORKER_SECRET, 'x-edge-client-ip': '203.0.113.9' }, env)).toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(loggedText()).toMatch(/x-edge-secret/);
    expect(loggedText()).toMatch(/does not match/i);
    expect(loggedText()).toMatch(/INACTIVE/);
  });

  it('a mismatch of a different length also warns (and is still refused)', () => {
    expect(trustedClientIp({ 'x-edge-secret': 'x', 'x-edge-client-ip': '203.0.113.9' }, env)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('never prints either secret value, not even partially', () => {
    trustedClientIp({ 'x-edge-secret': WORKER_SECRET, 'x-edge-client-ip': '203.0.113.9' }, env);
    trustedClientIp({ 'x-edge-secret': SECRET }, env);
    const text = loggedText();
    expect(text.length).toBeGreaterThan(0);
    for (const s of [SECRET, WORKER_SECRET]) {
      for (let i = 0; i + 4 <= s.length; i++) expect(text).not.toContain(s.slice(i, i + 4));
    }
  });

  it('secret matches but no client-IP header ⇒ limits off and ONE warning (worker not stamping the IP)', () => {
    for (let i = 0; i < 4; i++) expect(trustedClientIp({ 'x-edge-secret': SECRET }, env)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(loggedText()).toMatch(/x-edge-client-ip/);
  });

  it('secret matches but a malformed client IP ⇒ limits off and the same single warning', () => {
    expect(trustedClientIp({ 'x-edge-secret': SECRET, 'x-edge-client-ip': '<script>' }, env)).toBeNull();
    expect(trustedClientIp({ 'x-edge-secret': SECRET }, env)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('request without any x-edge-secret (not via the edge) ⇒ null, no warning', () => {
    expect(trustedClientIp({ 'x-edge-client-ip': '203.0.113.9' }, env)).toBeNull();
    expect(trustedClientIp({}, env)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('EDGE_SECRET unset ⇒ null and NO per-request warning (the existing one-time boot warning covers it)', () => {
    for (const e of [{}, { EDGE_SECRET: '' }, { EDGE_SECRET: '   ' }] as NodeJS.ProcessEnv[]) {
      expect(trustedClientIp({ 'x-edge-secret': WORKER_SECRET, 'x-edge-client-ip': '203.0.113.9' }, e)).toBeNull();
    }
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('ScratchPublicService boot warning (EDGE_SECRET unset) — behaviour unchanged', () => {
  let warn: jest.SpyInstance;
  const saved = process.env.EDGE_SECRET;
  beforeEach(() => {
    (ScratchPublicService as any).warnedNoEdgeIp = false;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    if (saved === undefined) delete process.env.EDGE_SECRET;
    else process.env.EDGE_SECRET = saved;
  });

  it('unset ⇒ one warning at construction, not repeated for later instances', () => {
    delete process.env.EDGE_SECRET;
    new ScratchPublicService({} as any);
    new ScratchPublicService({} as any);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/EDGE_SECRET is not set/);
  });

  it('set ⇒ no boot warning', () => {
    process.env.EDGE_SECRET = SECRET;
    new ScratchPublicService({} as any);
    expect(warn).not.toHaveBeenCalled();
  });
});
