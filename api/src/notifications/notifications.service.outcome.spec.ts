// notifyUserWithChannelsOutcome (incident 2026-12-23): EXACTLY notifyUserWithChannels' sends, but it reports what each
// paid leg did so the notification outbox can count it. notifyUserWithChannels itself still resolves undefined.
// Run: npx jest src/notifications/notifications.service.outcome.spec.ts
import { NotificationsService, NotifyUserWithChannelsParams } from './notifications.service';
import { ResolvedChannelConfig } from '../notification-templates/notification-templates.config';
import { Msg91SendError } from './msg91.service';

function makeSvc(send: jest.Mock, cfgOver: Partial<ResolvedChannelConfig> = {}, opts: { cfgThrows?: boolean; queueThrows?: boolean } = {}) {
  const queueCreate = jest.fn(async () => {
    if (opts.queueThrows) throw new Error('FK userId');
    return { id: 'q1' };
  });
  const prisma = { notificationQueue: { create: queueCreate }, messageDeliveryReceipt: { create: jest.fn(), updateMany: jest.fn() } };
  const svc = new NotificationsService(prisma as never, { sendWhatsappTemplate: send } as never, {} as never);
  const cfg: ResolvedChannelConfig = {
    mode: 'WHATSAPP', whatsappTemplate: 'bajaj_loyalty_points', smsTemplateId: '', masterSms: false, masterWhatsapp: true, ...cfgOver,
  };
  (svc as unknown as { templates: unknown }).templates = {
    getChannelConfig: opts.cfgThrows ? jest.fn().mockRejectedValue(new Error('db down')) : jest.fn().mockResolvedValue(cfg),
  };
  return { svc, queueCreate };
}

const params = (over: Partial<NotifyUserWithChannelsParams> = {}): NotifyUserWithChannelsParams => ({
  clientId: 'bajaj',
  userId: 'u1',
  eventKey: 'POINTS_CREDITED',
  recipientPhone: '9990000001',
  vars: { ownerName: 'Asha', pointsCredited: 120, redeemableBalance: 500, monthYear: 'July 2026', dateCredited: '06 Jul 2026' },
  subject: 'Points credited',
  body: 'You earned 120 points.',
  includeFreeChannels: true,
  ...over,
});

describe('NotificationsService.notifyUserWithChannelsOutcome', () => {
  it('WhatsApp sent → SENT, with the same template + ordered values as notifyUserWithChannels', async () => {
    const send = jest.fn().mockResolvedValue({ requestId: 'r1' });
    const { svc } = makeSvc(send);
    await expect(svc.notifyUserWithChannelsOutcome(params())).resolves.toEqual({ free: true, inApp: true, sms: 'NOT_SENT', whatsapp: 'SENT' });
    const viaOutcome = send.mock.calls[0];
    send.mockClear();
    await expect(svc.notifyUserWithChannels(params())).resolves.toBeUndefined();
    expect(send.mock.calls[0]).toEqual(viaOutcome);
    expect(viaOutcome.slice(0, 3)).toEqual(['9990000001', 'bajaj_loyalty_points', ['Asha', '120', '500', 'July 2026', '06 Jul 2026']]);
  });

  it('reports whether the bell row was actually written (a failed write → inApp false; notifyUser still resolves undefined)', async () => {
    const { svc } = makeSvc(jest.fn().mockResolvedValue({ requestId: 'r1' }), {}, { queueThrows: true });
    expect((await svc.notifyUserWithChannelsOutcome(params())).inApp).toBe(false);
    expect(await svc.notifyUserOutcome({ userId: 'u1', body: 'b' })).toEqual({ inApp: false });
    await expect(svc.notifyUser({ userId: 'u1', body: 'b' })).resolves.toBeUndefined();
    expect((await makeSvc(jest.fn()).svc.notifyUserOutcome({ userId: 'u1', body: 'b' })).inApp).toBe(true);
    // Free leg not attempted → inApp absent.
    expect((await makeSvc(jest.fn()).svc.notifyUserWithChannelsOutcome(params({ includeFreeChannels: false }))).inApp).toBeUndefined();
  });

  it('WhatsApp send throws → FAILED with the reason (never throws)', async () => {
    const { svc } = makeSvc(jest.fn().mockRejectedValue(new Error('MSG91 did not respond within 10s')));
    const o = await svc.notifyUserWithChannelsOutcome(params());
    expect(o.whatsapp).toBe('FAILED');
    expect(o.whatsappError).toMatch(/did not respond within 10s/);
  });

  it('carries the provider failure kind (so the outbox can tell certain non-sends from ambiguous ones)', async () => {
    const o = await makeSvc(jest.fn().mockRejectedValue(new Msg91SendError('Failed to send WhatsApp template x: down', 'HTTP', 503))).svc.notifyUserWithChannelsOutcome(params());
    expect(o.whatsappFailure).toEqual({ kind: 'HTTP', status: 503 });
    const u = await makeSvc(jest.fn().mockRejectedValue(new Error('weird'))).svc.notifyUserWithChannelsOutcome(params());
    expect(u.whatsappFailure).toEqual({ kind: 'UNKNOWN', status: null });
  });

  it('no phone → NOT_SENT "No mobile number on file"; channels off → NOT_SENT "not switched on"', async () => {
    const send = jest.fn();
    expect(await makeSvc(send).svc.notifyUserWithChannelsOutcome(params({ recipientPhone: null }))).toMatchObject({
      whatsapp: 'NOT_SENT', notSentReason: 'No mobile number on file',
    });
    expect(await makeSvc(send, { mode: 'OFF' }).svc.notifyUserWithChannelsOutcome(params())).toMatchObject({
      whatsapp: 'NOT_SENT', notSentReason: 'WhatsApp/SMS are not switched on for this message',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('an invalid template-variable override blocks the send → FAILED (counted, not silent)', async () => {
    const send = jest.fn();
    const o = await makeSvc(send, { whatsappVariablesError: 'unknown variable foo' }).svc.notifyUserWithChannelsOutcome(params());
    expect(o.whatsapp).toBe('FAILED');
    expect(o.whatsappError).toMatch(/variable settings are invalid/);
    expect(send).not.toHaveBeenCalled();
  });

  it('config unreadable → configError (paid channels not attempted)', async () => {
    const o = await makeSvc(jest.fn(), {}, { cfgThrows: true }).svc.notifyUserWithChannelsOutcome(params());
    expect(o.configError).toMatch(/could not be read/);
    expect(o.whatsapp).toBe('NOT_SENT');
  });

  it('SMS leg: queued → QUEUED; enqueue failure → FAILED with the reason', async () => {
    const cfg = { mode: 'SMS' as const, smsTemplateId: 'dlt1', masterSms: true };
    expect((await makeSvc(jest.fn(), cfg).svc.notifyUserWithChannelsOutcome(params({ includeFreeChannels: false }))).sms).toBe('QUEUED');
    const o = await makeSvc(jest.fn(), cfg, { queueThrows: true }).svc.notifyUserWithChannelsOutcome(params({ includeFreeChannels: false }));
    expect(o.sms).toBe('FAILED');
    expect(o.smsError).toMatch(/FK userId/);
  });

  it('paidChannelsFor reports the channels the config would use', async () => {
    expect(await makeSvc(jest.fn()).svc.paidChannelsFor('bajaj', 'POINTS_CREDITED')).toEqual({ channels: ['WHATSAPP'] });
    expect(await makeSvc(jest.fn(), { mode: 'BOTH', smsTemplateId: 'd', masterSms: true }).svc.paidChannelsFor('bajaj', 'POINTS_CREDITED')).toEqual({
      channels: ['WHATSAPP', 'SMS'],
    });
    expect((await makeSvc(jest.fn(), {}, { cfgThrows: true }).svc.paidChannelsFor('bajaj', 'POINTS_CREDITED')).channels).toEqual([]);
  });
});
