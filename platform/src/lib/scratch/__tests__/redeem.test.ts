/// <reference types="vitest/globals" />
/**
 * lib/scratch/redeem (WP-W5): fetch URLs/bodies, mobile + cases input rules, the honest delivery banner (green only on
 * real success, every failure named), resend need.
 * Run: npx vitest run src/lib/scratch/__tests__/redeem.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { casesProblem, deliveryBanner, needsResend, normaliseMobile, scratchRedeemApi, type RedemptionView } from '../redeem';

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

describe('lib/scratch/redeem', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(ok({}));
    vi.stubGlobal('fetch', fetchMock);
  });

  it('calls the documented endpoints with JSON bodies', async () => {
    await scratchRedeemApi.campaigns();
    await scratchRedeemApi.sendOtp('c 1', { outletCode: '12345', mobile: '9876543210' });
    await scratchRedeemApi.verifyOtp('c1', { outletCode: '12345', mobile: '9876543210', otp: '123456' });
    await scratchRedeemApi.quote('c1', { outletCode: '12345', mobile: '9876543210', cumulativeCases: '14.5' });
    await scratchRedeemApi.redeem('c1', { idempotencyKey: 'k1234567', outletCode: '12345', mobile: '9876543210', otpRef: 'o1', cumulativeCases: '14.5' });
    await scratchRedeemApi.mine('c1', 'cur');
    await scratchRedeemApi.resend('r1', ['SMS']);
    await scratchRedeemApi.resend('r2');
    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toEqual([
      '/api/scratch/redeem/campaigns',
      '/api/scratch/campaigns/c%201/redeem/send-otp',
      '/api/scratch/campaigns/c1/redeem/verify-otp',
      '/api/scratch/campaigns/c1/redeem/quote',
      '/api/scratch/campaigns/c1/redeem',
      '/api/scratch/campaigns/c1/redemptions/mine?cursor=cur',
      '/api/scratch/redemptions/r1/resend',
      '/api/scratch/redemptions/r2/resend',
    ]);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ outletCode: '12345', mobile: '9876543210' }) });
    expect(JSON.parse(fetchMock.mock.calls[6][1].body)).toEqual({ channels: ['SMS'] });
    expect(JSON.parse(fetchMock.mock.calls[7][1].body)).toEqual({});
  });

  it('passes the server refusal through as-is', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ message: "This outlet's registered mobile is ••••1234 — the OTP must go to that number." }) });
    const r = await scratchRedeemApi.sendOtp('c1', { outletCode: '1', mobile: '9876543210' });
    expect(r).toEqual({ ok: false, status: 409, message: "This outlet's registered mobile is ••••1234 — the OTP must go to that number." });
  });

  it('normalises mobiles like the server', () => {
    expect(normaliseMobile('+91 98765-43210')).toBe('9876543210');
    expect(normaliseMobile('09876543210')).toBe('9876543210');
    expect(normaliseMobile('12345')).toBeNull();
    expect(normaliseMobile('5876543210')).toBeNull();
  });

  it('cases input rules', () => {
    expect(casesProblem('14.5')).toBeNull();
    expect(casesProblem('')).toMatch(/Enter/);
    expect(casesProblem('1.234')).toMatch(/2 decimals/);
    expect(casesProblem('0')).toMatch(/more than 0/);
  });

  describe('deliveryBanner', () => {
    const m = (channel: 'WHATSAPP' | 'SMS', status: 'SENT' | 'FAILED' | 'NOT_CONFIGURED', error: string | null = null) => ({ id: 'x', kind: 'LINK', channel, status, error });
    it('green only when every channel sent', () => {
      expect(deliveryBanner({ messages: [m('WHATSAPP', 'SENT'), m('SMS', 'SENT')], allSent: true, anySent: true })).toEqual({ tone: 'success', title: expect.any(String), lines: [] });
    });
    it('amber with every failure named when some sent', () => {
      const b = deliveryBanner({ messages: [m('WHATSAPP', 'SENT'), m('SMS', 'FAILED', 'DLT rejected')], allSent: false, anySent: true });
      expect(b.tone).toBe('warning');
      expect(b.lines).toEqual(['SMS: Failed — DLT rejected']);
    });
    it('red when nothing sent', () => {
      const b = deliveryBanner({ messages: [m('WHATSAPP', 'NOT_CONFIGURED', 'template not set'), m('SMS', 'FAILED')], allSent: false, anySent: false });
      expect(b.tone).toBe('error');
      expect(b.title).toMatch(/did NOT reach/);
      expect(b.lines).toHaveLength(2);
    });
  });

  it('needsResend: unfinished outlet with any channel not sent', () => {
    const v = (over: Partial<RedemptionView>): RedemptionView =>
      ({ outletProgress: 'LINK_SENT', delivery: [{ channel: 'SMS', status: 'SENT', error: null, at: '', neverSent: false }], ...over }) as RedemptionView;
    expect(needsResend(v({}))).toBe(false);
    expect(needsResend(v({ delivery: [{ channel: 'SMS', status: 'NEVER_SENT', error: 'x', at: '', neverSent: true }] }))).toBe(true);
    expect(needsResend(v({ outletProgress: 'SCRATCHED', delivery: [] }))).toBe(false);
  });
});

describe('statusLabel (UI/UX audit)', () => {
  it('known codes use their label; unknown ones are spelled out', async () => {
    const { statusLabel } = await import('../redeem');
    expect(statusLabel('SENT')).toBe('Sent');
    expect(statusLabel('RATE_LIMITED')).toBe('Rate limited');
  });
});
