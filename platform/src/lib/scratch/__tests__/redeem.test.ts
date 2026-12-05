// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * lib/scratch/redeem (WP-W5): fetch URLs/bodies, mobile + cases input rules, the honest delivery banner (green only on
 * real success, every failure named), resend need.
 * Run: npx vitest run src/lib/scratch/__tests__/redeem.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  casesProblem,
  deliveryBanner,
  LEGACY_REDEEM_CAMPAIGN_KEY,
  needsResend,
  normaliseMobile,
  rememberCampaign,
  rememberedCampaign,
  rowStatus,
  tooManyChecks,
  scratchRedeemApi,
  UNTRACKED_NOTE,
  type MessageStatus,
  type RedemptionView,
} from '../redeem';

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
    const m = (channel: 'WHATSAPP' | 'SMS', status: MessageStatus, error: string | null = null) => ({ id: 'x', kind: 'LINK', channel, status, error });
    it('green when every channel went out — but it never claims delivery before the delivery report', () => {
      const b = deliveryBanner({ messages: [m('WHATSAPP', 'SENT'), m('SMS', 'SENT_UNTRACKED')], allSent: true, anySent: true });
      expect(b.tone).toBe('success');
      expect(b.title).not.toMatch(/delivered to/);
      expect(b.title).toMatch(/delivery report/);
      expect(b.lines).toEqual(['WhatsApp: Sent — waiting for delivery report', 'SMS: Sent — delivery not tracked']);
    });
    it('tracking OFF on every channel: never promises a delivery report that will not come (§10A)', () => {
      const b = deliveryBanner({ messages: [m('WHATSAPP', 'SENT_UNTRACKED'), m('SMS', 'SENT_UNTRACKED')], allSent: true, anySent: true });
      expect(b.tone).toBe('success');
      expect(b.title).toBe("The link was sent on every channel. Delivery reports are not switched on, so delivery can't be confirmed here.");
      expect(b.title).not.toMatch(/when the delivery report arrives/);
    });
    it('says "delivered" only when every channel is confirmed delivered / read', () => {
      const b = deliveryBanner({ messages: [m('WHATSAPP', 'READ'), m('SMS', 'DELIVERED')], allSent: true, anySent: true });
      expect(b.title).toMatch(/delivered to the outlet on every channel/);
      expect(b.lines).toEqual(['WhatsApp: Read', 'SMS: Delivered']);
    });
    it('a message reported NOT delivered is a named failure', () => {
      const b = deliveryBanner({ messages: [m('WHATSAPP', 'DELIVERED'), m('SMS', 'FAILED', 'Not delivered: Number blocked')], allSent: false, anySent: true });
      expect(b.tone).toBe('warning');
      expect(b.lines).toEqual(['SMS: Failed — Not delivered: Number blocked']);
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
    expect(needsResend(v({ delivery: [{ channel: 'SMS', status: 'DELIVERED', error: null, at: '', neverSent: false }] }))).toBe(false);
    expect(needsResend(v({ delivery: [{ channel: 'SMS', status: 'FAILED', error: 'Not delivered: x', at: '', neverSent: false, deliveryFailed: true }] }))).toBe(true);
    // No delivery report after 24 h is a problem; a report that was only removed later is not.
    expect(needsResend(v({ delivery: [{ channel: 'SMS', status: 'NO_REPORT', error: 'x', at: '', neverSent: false }] }))).toBe(true);
    expect(needsResend(v({ delivery: [{ channel: 'SMS', status: 'SENT_REPORT_GONE', error: null, at: '', neverSent: false }] }))).toBe(false);
  });
});

describe('rowStatus — one plain status per My-redemptions row (owner 2026-12-07, R9)', () => {
  const d = (channel: 'WHATSAPP' | 'SMS', status: MessageStatus, error: string | null = null) => ({ channel, status, error, at: '', neverSent: status === 'NEVER_SENT' });
  const row = (delivery: ReturnType<typeof d>[], outletProgress: RedemptionView['outletProgress'] = 'LINK_SENT') => ({ delivery, outletProgress });

  it('"Reached the outlet" only on a confirmed delivery report (or the outlet opened the link)', () => {
    expect(rowStatus(row([d('WHATSAPP', 'READ'), d('SMS', 'FAILED', 'DLT')]))).toMatchObject({ tone: 'success', label: 'Reached the outlet' });
    expect(rowStatus(row([d('SMS', 'DELIVERED')]))).toMatchObject({ tone: 'success', label: 'Reached the outlet', note: null });
    expect(rowStatus(row([d('SMS', 'FAILED', 'x')], 'OPENED'))).toEqual({ tone: 'success', label: 'Reached the outlet', note: 'The outlet has opened the link.' });
    expect(rowStatus(row([], 'SCRATCHED')).note).toBe('The outlet has scratched the cards.');
    // accepted is NOT reached
    for (const s of ['SENT', 'SENT_UNTRACKED', 'SENT_REPORT_GONE', 'QUEUED', 'NO_REPORT'] as MessageStatus[]) {
      expect(rowStatus(row([d('SMS', s)])).label).not.toMatch(/Reached/);
    }
  });

  it('waiting / sending', () => {
    expect(rowStatus(row([d('WHATSAPP', 'SENT'), d('SMS', 'FAILED', 'DLT')]))).toMatchObject({ tone: 'info', label: 'Waiting for delivery report' });
    expect(rowStatus(row([d('WHATSAPP', 'QUEUED')]))).toMatchObject({ tone: 'warning', label: 'Sending…' });
  });

  it('delivery reports off: never claims delivery; says reports are not switched on (UNTRACKED_NOTE)', () => {
    const s = rowStatus(row([d('WHATSAPP', 'SENT_UNTRACKED'), d('SMS', 'SENT_UNTRACKED')]));
    expect(s).toEqual({ tone: 'info', label: "Sent — delivery can't be confirmed", note: UNTRACKED_NOTE });
    // only partly untracked (the other channel failed): no blanket note, still not "reached"
    // N1 (audit 2026-12-07): a blue / green status with a failed channel says so in the note.
    expect(rowStatus(row([d('WHATSAPP', 'SENT_UNTRACKED'), d('SMS', 'FAILED', 'x')]))).toEqual({ tone: 'info', label: "Sent — delivery can't be confirmed", note: 'SMS failed' });
  });

  it('failures are red and say what to do', () => {
    expect(rowStatus(row([]))).toMatchObject({ tone: 'danger', label: 'No message recorded — send a new link' });
    expect(rowStatus(row([d('WHATSAPP', 'FAILED', 'Not delivered: x'), d('SMS', 'NEVER_SENT')]))).toMatchObject({ tone: 'danger', label: 'Not delivered — send a new link' });
    expect(rowStatus(row([d('SMS', 'NOT_CONFIGURED')]))).toMatchObject({ tone: 'danger', label: 'Not delivered — send a new link' });
    expect(rowStatus(row([d('SMS', 'INVALID_RECIPIENT')]))).toMatchObject({ tone: 'danger' });
    expect(rowStatus(row([d('SMS', 'NO_REPORT', 'x'), d('WHATSAPP', 'FAILED')]))).toMatchObject({ tone: 'danger', label: 'No delivery report — send a new link' });
  });

  it('N1: green / blue status + a failed channel → "<channel> failed" note (never contradicts the resend button)', () => {
    expect(rowStatus(row([d('WHATSAPP', 'DELIVERED'), d('SMS', 'FAILED', 'DLT')]))).toEqual({ tone: 'success', label: 'Reached the outlet', note: 'SMS failed' });
    expect(rowStatus(row([d('WHATSAPP', 'SENT'), d('SMS', 'FAILED', 'DLT')])).note).toBe('SMS failed');
    expect(rowStatus(row([d('WHATSAPP', 'DELIVERED'), d('SMS', 'DELIVERED')])).note).toBeNull();
    // once the outlet opened the link, a failed channel no longer matters
    expect(rowStatus(row([d('SMS', 'FAILED', 'x')], 'OPENED')).note).toBe('The outlet has opened the link.');
  });

  it('closed campaign: no "send a new link" instruction', () => {
    expect(rowStatus(row([d('SMS', 'FAILED', 'x')]), { closed: true })).toMatchObject({ tone: 'danger', label: 'Not delivered' });
    expect(rowStatus(row([]), { closed: true }).label).toBe('No message recorded');
    expect(rowStatus(row([d('SMS', 'FAILED', 'x')])).label).toBe('Not delivered — send a new link');
  });

  it('N3: plain words for HTTP 429 on look-up / card check', () => {
    expect(tooManyChecks('Check cards')).toBe('Too many checks — wait a minute, then press Check cards.');
    expect(tooManyChecks('Look up')).toBe('Too many checks — wait a minute, then press Look up.');
  });
});

describe('remembered campaign — one portal-wide memory (bug fix 2026-12-07)', () => {
  const PORTAL = 'scratch.portal.campaign';
  beforeEach(() => localStorage.clear());

  it('reads and writes the portal key (the same one every other scratch page uses)', () => {
    rememberCampaign('c9');
    expect(localStorage.getItem(PORTAL)).toBe('c9');
    expect(localStorage.getItem(LEGACY_REDEEM_CAMPAIGN_KEY)).toBeNull();
    localStorage.setItem(PORTAL, 'c3');
    expect(rememberedCampaign()).toBe('c3');
  });

  it('one-time fallback: only the old Redeem key → used, moved to the portal key, old key removed', () => {
    localStorage.setItem(LEGACY_REDEEM_CAMPAIGN_KEY, 'old1');
    expect(rememberedCampaign()).toBe('old1');
    expect(localStorage.getItem(PORTAL)).toBe('old1');
    expect(localStorage.getItem(LEGACY_REDEEM_CAMPAIGN_KEY)).toBeNull();
    expect(rememberedCampaign()).toBe('old1');
  });

  it('both keys: the portal choice wins and the old key is dropped', () => {
    localStorage.setItem(LEGACY_REDEEM_CAMPAIGN_KEY, 'old1');
    localStorage.setItem(PORTAL, 'new1');
    expect(rememberedCampaign()).toBe('new1');
    expect(localStorage.getItem(PORTAL)).toBe('new1');
    expect(localStorage.getItem(LEGACY_REDEEM_CAMPAIGN_KEY)).toBeNull();
  });

  it('nothing remembered → null', () => {
    expect(rememberedCampaign()).toBeNull();
  });
});

describe('statusLabel (UI/UX audit)', () => {
  it('known codes use their label; unknown ones are spelled out', async () => {
    const { statusLabel } = await import('../redeem');
    expect(statusLabel('RATE_LIMITED')).toBe('Rate limited');
  });
  it('delivery labels in plain words — "Sent" never implies delivered (§10A)', async () => {
    const { statusLabel, deliveryText, deliveryTone } = await import('../redeem');
    expect(statusLabel('SENT')).toBe('Sent — waiting for delivery report');
    expect(statusLabel('SENT_UNTRACKED')).toBe('Sent — delivery not tracked');
    expect(statusLabel('SENT_REPORT_GONE')).toBe('Sent — delivery report no longer available');
    expect(statusLabel('NO_REPORT')).toBe('No delivery report after 24 h');
    expect(deliveryText({ status: 'NO_REPORT', error: 'Sent, but no delivery report came back within 24 hours.' })).toBe(
      'No delivery report after 24 h — Sent, but no delivery report came back within 24 hours.',
    );
    expect(deliveryTone('NO_REPORT')).toBe('danger');
    expect(deliveryTone('SENT_REPORT_GONE')).toBe('info');
    expect(statusLabel('DELIVERED')).toBe('Delivered');
    expect(statusLabel('READ')).toBe('Read');
    expect(deliveryText({ status: 'FAILED', error: 'Not delivered: Number blocked' })).toBe('Failed — Not delivered: Number blocked');
    expect(deliveryText({ status: 'DELIVERED', error: null })).toBe('Delivered');
    expect(deliveryTone('DELIVERED')).toBe('success');
    expect(deliveryTone('READ')).toBe('success');
    expect(deliveryTone('SENT')).toBe('info');
    expect(deliveryTone('FAILED')).toBe('danger');
  });
});
