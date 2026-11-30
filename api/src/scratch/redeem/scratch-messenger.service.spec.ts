import { ScratchMessengerService } from './scratch-messenger.service';

const LINK = 'https://uat-pladisindia.gifsy.in/sc/AbCdEfGhIjKlMnOpQrStUv';
const HASH = 'h1';

const settings = {
  productLabel: 'Pladis biscuits',
  whatsapp: {
    link: { templateName: 'sc_link', bodyVars: ['outletName', 'cardCount', 'link'] },
    linkResend: { templateName: 'sc_link_again', bodyVars: ['link'] },
    amountRevealed: { templateName: 'sc_amount', bodyVars: ['outletName', 'totalAmount'] },
  },
  sms: { link: { dltTemplateId: 'dlt1', registeredUrlPrefix: 'https://uat-pladisindia.gifsy.in/sc/', vars: { var1: 'link', var2: 'club' } } },
};

function setup(over: { msg?: Record<string, unknown>; red?: Record<string, unknown>; features?: unknown; configured?: boolean } = {}) {
  const msgRow = {
    id: 'm1',
    clientId: 'pladis',
    campaignId: 'c1',
    kind: 'LINK',
    channel: 'WHATSAPP',
    bodyVarsRef: { linkTokenHash: HASH },
    redemptionId: 'r1',
    status: 'QUEUED',
    error: null,
    ...over.msg,
  };
  const red = {
    id: 'r1',
    ref: 'SC-PL25-000001',
    outletMobile: '9876543210',
    cardCount: 2,
    linkTokenHash: HASH,
    amountMessageSentAt: null,
    outlet: { outletCode: '12345', name: 'Ravi Stores' },
    club: { name: 'Gold' },
    campaign: { name: 'Pilot', endsAt: new Date(Date.now() + 86_400_000), settings },
    cards: [
      { amountPaise: 1000n, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
      { amountPaise: 5000n, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
    ],
    ...over.red,
  };
  const prisma = {
    scratchMessage: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(msgRow),
      findMany: jest.fn().mockResolvedValue([{ id: 'm1' }]),
      update: jest.fn().mockResolvedValue({ kind: msgRow.kind, redemptionId: 'r1' }),
    },
    scratchRedemption: {
      findFirst: jest.fn().mockResolvedValue(red),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    client: { findUnique: jest.fn().mockResolvedValue({ features: over.features ?? { scratchCards: true }, status: 'ACTIVE' }) },
  };
  const notifications = { sendTrackedWhatsappTemplate: jest.fn().mockResolvedValue({ receiptId: 'rc1', requestId: 'req1', error: null }) };
  const msg91 = {
    isWhatsappConfigured: jest.fn().mockReturnValue(over.configured ?? true),
    sendSms: jest.fn().mockResolvedValue({ requestId: 'sms1' }),
  };
  const svc = new ScratchMessengerService(prisma as never, notifications as never, msg91 as never);
  const finalData = () => prisma.scratchMessage.update.mock.calls[0]?.[0]?.data;
  return { svc, prisma, notifications, msg91, finalData };
}

describe('ScratchMessengerService', () => {
  it('sends a WhatsApp link with the link as a body variable and marks SENT', async () => {
    const t = setup();
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o).toMatchObject({ status: 'SENT', error: null });
    expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '9876543210', templateName: 'sc_link', bodyValues: ['Ravi Stores', '2', LINK], secretValues: [LINK], eventKey: 'scratch.link' }),
    );
    expect(t.finalData()).toMatchObject({ status: 'SENT', providerRequestId: 'req1', receiptId: 'rc1', error: null });
  });

  it('claims before sending: a row already attempted is not sent again', async () => {
    const t = setup({ msg: { status: 'QUEUED' } });
    t.prisma.scratchMessage.updateMany.mockResolvedValueOnce({ count: 0 });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(t.notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();
    expect(o.status).toBe('QUEUED');
    expect(o.error).toMatch(/another request/);
  });

  it('NOT_CONFIGURED when MSG91 has no auth key (msg91 would silently skip)', async () => {
    const t = setup({ configured: false });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.status).toBe('NOT_CONFIGURED');
    expect(t.notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();
    expect(t.finalData().status).toBe('NOT_CONFIGURED');
  });

  it('INVALID_RECIPIENT for a non-10-digit mobile', async () => {
    const t = setup({ red: { outletMobile: '919876543210' } });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.status).toBe('INVALID_RECIPIENT');
  });

  it('FAILED with the provider reason, link scrubbed', async () => {
    const t = setup();
    t.notifications.sendTrackedWhatsappTemplate.mockResolvedValueOnce({ receiptId: null, requestId: null, error: `bad template for ${LINK}` });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.status).toBe('FAILED');
    expect(o.error).toBe('bad template for [link]');
    expect(t.finalData().error).not.toContain('AbCdEf');
  });

  it('NOT_CONFIGURED when the WhatsApp template is missing', async () => {
    const t = setup({ red: { campaign: { name: 'P', endsAt: new Date(), settings: {} } } });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o).toMatchObject({ status: 'NOT_CONFIGURED' });
    expect(o.error).toMatch(/template is not set/);
  });

  it('a link superseded by rotation is not sent (FAILED, named)', async () => {
    const t = setup({ red: { linkTokenHash: 'newer' } });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.status).toBe('FAILED');
    expect(o.error).toMatch(/replaced by a newer link/);
  });

  it('module switched off ⇒ FAILED, nothing sent', async () => {
    const t = setup({ features: {} });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.status).toBe('FAILED');
    expect(o.error).toMatch(/switched off/);
    expect(t.notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();
  });

  it('refuses to put the secret total amount into a link message', async () => {
    const s = { ...settings, whatsapp: { ...settings.whatsapp, link: { templateName: 'x', bodyVars: ['totalAmount', 'link'] } } };
    const t = setup({ red: { campaign: { name: 'P', endsAt: new Date(), settings: s } } });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.status).toBe('FAILED');
    expect(o.error).toMatch(/hidden until the outlet scratches/);
  });

  it('an empty template variable is FAILED, never sent blank', async () => {
    const s = { ...settings, productLabel: '', whatsapp: { ...settings.whatsapp, link: { templateName: 'x', bodyVars: ['productLabel', 'link'] } } };
    const t = setup({ red: { campaign: { name: 'P', endsAt: new Date(), settings: s } } });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.error).toMatch(/"productLabel" has no value/);
  });

  describe('SMS', () => {
    it('sends via sendSms with DLT vars', async () => {
      const t = setup({ msg: { channel: 'SMS' } });
      const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
      expect(o.status).toBe('SENT');
      expect(t.msg91.sendSms).toHaveBeenCalledWith('9876543210', 'dlt1', { var1: LINK, var2: 'Gold' }, { secretValues: [LINK] });
    });

    it('refuses a link outside the DLT-registered prefix', async () => {
      const t = setup({ msg: { channel: 'SMS' } });
      const [o] = await t.svc.sendLinkMessages(['m1'], 'https://evil.example/sc/AbCdEfGhIjKlMnOpQrStUv');
      expect(o.status).toBe('FAILED');
      expect(o.error).toMatch(/DLT-registered/);
      expect(t.msg91.sendSms).not.toHaveBeenCalled();
    });

    it('a provider throw ⇒ FAILED with the scrubbed reason', async () => {
      const t = setup({ msg: { channel: 'SMS' } });
      t.msg91.sendSms.mockRejectedValueOnce(new Error('MSG91 said no'));
      const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
      expect(o).toMatchObject({ status: 'FAILED', error: 'MSG91 said no' });
    });

    it('NOT_CONFIGURED without the SMS template', async () => {
      const t = setup({ msg: { channel: 'SMS' }, red: { campaign: { name: 'P', endsAt: new Date(), settings: { whatsapp: settings.whatsapp } } } });
      const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
      expect(o.status).toBe('NOT_CONFIGURED');
    });
  });

  describe('drain (AMOUNT_REVEALED from the outlet page)', () => {
    it('sends the amount message with the revealed total and stamps amountMessageSentAt once', async () => {
      const t = setup({ msg: { kind: 'AMOUNT_REVEALED', bodyVarsRef: { kind: 'amountRevealed' } } });
      t.prisma.scratchMessage.update.mockResolvedValueOnce({ kind: 'AMOUNT_REVEALED', redemptionId: 'r1' });
      const out = await t.svc.drainQueued();
      expect(out[0].status).toBe('SENT');
      expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: 'sc_amount', bodyValues: ['Ravi Stores', '₹60.00'] }),
      );
      expect(t.prisma.scratchRedemption.updateMany).toHaveBeenCalledWith({
        where: { id: 'r1', amountMessageSentAt: null },
        data: { amountMessageSentAt: expect.any(Date) },
      });
      // Only drainable, never-attempted QUEUED rows are picked up — link rows are never drained (no token).
      expect(t.prisma.scratchMessage.findMany.mock.calls[0][0].where).toEqual({
        status: 'QUEUED',
        attemptedAt: null,
        kind: { in: ['AMOUNT_REVEALED', 'APPROVED', 'CREDITED'] },
      });
    });

    it('a second amount message for the same redemption is refused (single send)', async () => {
      const t = setup({ msg: { kind: 'AMOUNT_REVEALED' }, red: { amountMessageSentAt: new Date() } });
      const out = await t.svc.drainQueued();
      expect(out[0].status).toBe('FAILED');
      expect(out[0].error).toMatch(/sent once only/);
    });

    it('a link row reaching the sender without the link is FAILED, never sent blank', async () => {
      const t = setup();
      const out = await t.svc.drainQueued(); // (defensive — the drain query excludes link kinds)
      expect(out[0].status).toBe('FAILED');
      expect(out[0].error).toMatch(/never stored/);
    });

    it('an unexpected DB error is recorded as FAILED and reported, never thrown', async () => {
      const t = setup();
      t.prisma.scratchRedemption.findFirst.mockRejectedValueOnce(new Error(`db down ${LINK}`));
      const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
      expect(o.status).toBe('FAILED');
      expect(o.error).toContain('[link]');
      expect(t.prisma.scratchMessage.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'm1', status: 'QUEUED' },
        data: { status: 'FAILED', error: expect.stringContaining('Send error') },
      });
    });
  });
});
