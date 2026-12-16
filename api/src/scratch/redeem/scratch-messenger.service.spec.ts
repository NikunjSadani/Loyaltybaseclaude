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
    messageDeliveryReceipt: {
      create: jest.fn(async (a: { data: { crqid: string } }) => ({ id: 'rcs1', crqid: a.data.crqid })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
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
  describe('Q8 (owner 2026-12-03): CREDITED is never sent with a ₹0 paid total', () => {
    const credited = (cards: { amountPaise: bigint | null; approvalStatus: string; payoutStatus: string }[]) =>
      setup({
        msg: { kind: 'CREDITED', bodyVarsRef: { kind: 'credited' } },
        red: {
          cards,
          campaign: { name: 'Pilot', endsAt: new Date(), settings: { ...settings, whatsapp: { ...settings.whatsapp, credited: { templateName: 'sc_credited', bodyVars: ['ref', 'totalAmount'] } } } },
        },
      });
    it('every paid card came back from the bank after queuing ⇒ FAILED "nothing is paid any more", nothing sent', async () => {
      const t = credited([{ amountPaise: 5000n, approvalStatus: 'APPROVED', payoutStatus: 'FAILED' }]);
      const [o] = await t.svc.sendQueuedMessages(['m1']);
      expect(o).toMatchObject({ kind: 'CREDITED', status: 'FAILED', error: 'nothing is paid any more (bank return after queuing)' });
      expect(t.notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();
      expect(t.finalData()).toMatchObject({ status: 'FAILED', error: 'nothing is paid any more (bank return after queuing)', sentAt: null });
    });
    it('even when WhatsApp is not configured (the ₹0 check comes first — the reason is the real one)', async () => {
      const t = credited([{ amountPaise: 5000n, approvalStatus: 'APPROVED', payoutStatus: 'EXPORTED' }]);
      (t.msg91.isWhatsappConfigured as jest.Mock).mockReturnValue(false);
      const [o] = await t.svc.sendQueuedMessages(['m1']);
      expect(o).toMatchObject({ status: 'FAILED', error: 'nothing is paid any more (bank return after queuing)' });
    });
    it('a paid total > ₹0 at send time is sent with THAT total (read at send time)', async () => {
      const t = credited([
        { amountPaise: 5000n, approvalStatus: 'APPROVED', payoutStatus: 'PAID' },
        { amountPaise: 2000n, approvalStatus: 'APPROVED', payoutStatus: 'FAILED' },
      ]);
      const [o] = await t.svc.sendQueuedMessages(['m1']);
      expect(o).toMatchObject({ status: 'SENT' });
      expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(expect.objectContaining({ templateName: 'sc_credited', bodyValues: ['SC-PL25-000001', '₹50.00'] }));
    });
  });

  it('sends a WhatsApp link with the link as a body variable and marks SENT', async () => {
    const t = setup();
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o).toMatchObject({ status: 'SENT', error: null });
    expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '9876543210', templateName: 'sc_link', bodyValues: ['Ravi Stores', '2', LINK], secretValues: [LINK], eventKey: 'scratch.link' }),
    );
    expect(t.finalData()).toMatchObject({ status: 'SENT', providerRequestId: 'req1', receiptId: 'rc1', error: null });
  });

  it('free outlet names (owner 2026-12-16): the outletName variable never carries a line break, tab, invisible character or 4+ spaces (WhatsApp refuses them)', async () => {
    const t = setup({ red: { outlet: { outletCode: '12345', name: ' Sharma (Main)\n#2\t\u200B@Gate+1     😀 ' } } });
    await t.svc.sendLinkMessages(['m1'], LINK);
    const [name] = (t.notifications.sendTrackedWhatsappTemplate as jest.Mock).mock.calls[0][0].bodyValues as string[];
    expect(name).toBe('Sharma (Main) #2 @Gate+1 😀');
    expect(name).not.toMatch(/[\n\r\t]| {4,}/);
    // A name that is only invisible characters falls back to the outlet ID — never an empty variable.
    const blank = setup({ red: { outlet: { outletCode: '12345', name: '\u200B\n' } } });
    await blank.svc.sendLinkMessages(['m1'], LINK);
    expect((blank.notifications.sendTrackedWhatsappTemplate as jest.Mock).mock.calls[0][0].bodyValues[0]).toBe('12345');
  });

  it('a redemption Gifsy deleted after the row was queued / claimed ⇒ NOT sent, recorded as cancelled (checked at send time)', async () => {
    const cases: Array<[Record<string, unknown>, (t: ReturnType<typeof setup>) => Promise<Array<{ status: string; error: string | null }>>]> = [
      [{}, (t) => t.svc.sendLinkMessages(['m1'], LINK)],
      [{ kind: 'APPROVED', bodyVarsRef: { kind: 'approved' } }, (t) => t.svc.sendQueuedMessages(['m1'])],
    ];
    for (const [msg, send] of cases) {
      const t = setup({ msg, red: { deletedAt: new Date() } });
      const [o] = await send(t);
      expect(o).toMatchObject({ status: 'FAILED', error: 'Not sent — the redemption was deleted by Gifsy.' });
      expect(t.notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();
      expect(t.msg91.sendSms).not.toHaveBeenCalled();
      expect(t.finalData()).toMatchObject({ status: 'FAILED', error: 'Not sent — the redemption was deleted by Gifsy.', sentAt: null });
    }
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

  describe('amountNumber — the same amount without the ₹ sign (Pladis "Amount ₹{{1}}" templates)', () => {
    it('is refused in a link message exactly like totalAmount (WhatsApp link, link-resend and SMS), nothing sent', async () => {
      const wa = { ...settings, whatsapp: { ...settings.whatsapp, link: { templateName: 'x', bodyVars: ['amountNumber', 'link'] } } };
      const t1 = setup({ red: { campaign: { name: 'P', endsAt: new Date(), settings: wa } } });
      const [o1] = await t1.svc.sendLinkMessages(['m1'], LINK);
      expect(o1).toMatchObject({ status: 'FAILED' });
      expect(o1.error).toMatch(/hidden until the outlet scratches/);
      expect(t1.notifications.sendTrackedWhatsappTemplate).not.toHaveBeenCalled();

      const resend = { ...settings, whatsapp: { ...settings.whatsapp, linkResend: { templateName: 'x', bodyVars: ['link', 'amountNumber'] } } };
      const t2 = setup({ msg: { kind: 'LINK_RESEND' }, red: { campaign: { name: 'P', endsAt: new Date(), settings: resend } } });
      const [o2] = await t2.svc.sendLinkMessages(['m1'], LINK);
      expect(o2.status).toBe('FAILED');
      expect(o2.error).toMatch(/hidden until the outlet scratches/);

      const sms = { ...settings, sms: { link: { ...settings.sms.link, vars: { var1: 'link', var2: 'amountNumber' } } } };
      const t3 = setup({ msg: { channel: 'SMS' }, red: { campaign: { name: 'P', endsAt: new Date(), settings: sms } } });
      const [o3] = await t3.svc.sendLinkMessages(['m1'], LINK);
      expect(o3.status).toBe('FAILED');
      expect(o3.error).toMatch(/hidden until the outlet scratches/);
      expect(t3.msg91.sendSms).not.toHaveBeenCalled();
    });

    it('amount-revealed: whole total ⇒ no decimals, no ₹ (totalAmount alongside is unchanged)', async () => {
      const s = { ...settings, whatsapp: { ...settings.whatsapp, amountRevealed: { templateName: 'sc_amount', bodyVars: ['amountNumber', 'totalAmount'] } } };
      const t = setup({
        msg: { kind: 'AMOUNT_REVEALED', bodyVarsRef: { kind: 'amountRevealed' } },
        red: {
          campaign: { name: 'Pilot', endsAt: new Date(), settings: s },
          cards: [
            { amountPaise: 2500000n, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
            { amountPaise: 10000000n, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
          ],
        },
      });
      const [o] = await t.svc.sendQueuedMessages(['m1']);
      expect(o.status).toBe('SENT');
      expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: 'sc_amount', bodyValues: ['1,25,000', '₹1,25,000.00'] }),
      );
    });

    it('approved: the APPROVED total only, 2 decimals when not whole', async () => {
      const s = { ...settings, whatsapp: { ...settings.whatsapp, approved: { templateName: 'sc_ok', bodyVars: ['ref', 'amountNumber'] } } };
      const t = setup({
        msg: { kind: 'APPROVED', bodyVarsRef: { kind: 'approved' } },
        red: {
          campaign: { name: 'Pilot', endsAt: new Date(), settings: s },
          cards: [
            { amountPaise: 25050n, approvalStatus: 'APPROVED', payoutStatus: 'NONE' },
            { amountPaise: 5000n, approvalStatus: 'REJECTED', payoutStatus: 'NONE' },
          ],
        },
      });
      const [o] = await t.svc.sendQueuedMessages(['m1']);
      expect(o.status).toBe('SENT');
      expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: 'sc_ok', bodyValues: ['SC-PL25-000001', '250.50'] }),
      );
    });

    it('credited (Pladis credit_scratch_pladis "Amount ₹{{1}} … Reference ID: {{2}}"): the PAID total, never "₹₹"', async () => {
      const s = { ...settings, whatsapp: { ...settings.whatsapp, credited: { templateName: 'credit_scratch_pladis', bodyVars: ['amountNumber', 'ref'] } } };
      const t = setup({
        msg: { kind: 'CREDITED', bodyVarsRef: { kind: 'credited' } },
        red: {
          campaign: { name: 'Pilot', endsAt: new Date(), settings: s },
          cards: [
            { amountPaise: 25000n, approvalStatus: 'APPROVED', payoutStatus: 'PAID' },
            { amountPaise: 2000n, approvalStatus: 'APPROVED', payoutStatus: 'FAILED' },
          ],
        },
      });
      const [o] = await t.svc.sendQueuedMessages(['m1']);
      expect(o.status).toBe('SENT');
      expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: 'credit_scratch_pladis', bodyValues: ['250', 'SC-PL25-000001'] }),
      );
    });
  });

  it('"Hide the tier" ON: a template with the club variable is FAILED with the reason — the tier is never sent; OFF sends it', async () => {
    const s = { ...settings, whatsapp: { ...settings.whatsapp, link: { templateName: 'x', bodyVars: ['club', 'link'] } } };
    const on = setup({ features: { scratchCards: true, scratchHideTier: true }, red: { campaign: { name: 'P', endsAt: new Date(), settings: s } } });
    const [o] = await on.svc.sendLinkMessages(['m1'], LINK);
    expect(o.status).toBe('FAILED');
    expect(o.error).toMatch(/club \(tier\) variable/);
    const off = setup({ red: { campaign: { name: 'P', endsAt: new Date(), settings: s } } });
    const [p] = await off.svc.sendLinkMessages(['m1'], LINK);
    expect(p.status).not.toBe('FAILED');
  });

  it('an empty template variable is FAILED, never sent blank', async () => {
    const s = { ...settings, productLabel: '', whatsapp: { ...settings.whatsapp, link: { templateName: 'x', bodyVars: ['productLabel', 'link'] } } };
    const t = setup({ red: { campaign: { name: 'P', endsAt: new Date(), settings: s } } });
    const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
    expect(o.error).toMatch(/"productLabel" has no value/);
  });

  describe('SMS', () => {
    it('owner 2026-12-16: the outlet name is cut to 27 + "..." in SMS only when over 30 characters; WhatsApp keeps it whole', async () => {
      const long = 'Sharma General Stores Main Road Branch'; // 38 characters
      const smsSettings = { ...settings, sms: { link: { ...settings.sms.link, vars: { var1: 'link', var2: 'outletName' } } } };
      const t = setup({ msg: { channel: 'SMS' }, red: { outlet: { outletCode: '12345', name: long }, campaign: { name: 'Pilot', endsAt: new Date(Date.now() + 86_400_000), settings: smsSettings } } });
      await t.svc.sendLinkMessages(['m1'], LINK);
      expect(t.msg91.sendSms).toHaveBeenCalledWith('9876543210', 'dlt1', { var1: LINK, var2: 'Sharma General Stores Main ...' }, { secretValues: [LINK] });
      const w = setup({ red: { outlet: { outletCode: '12345', name: long } } });
      await w.svc.sendLinkMessages(['m1'], LINK);
      expect((w.notifications.sendTrackedWhatsappTemplate as jest.Mock).mock.calls[0][0].bodyValues[0]).toBe(long);
    });

    it('sends via sendSms with DLT vars (delivery tracking off ⇒ no receipt, no crqid — unchanged)', async () => {
      const t = setup({ msg: { channel: 'SMS' } });
      const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
      expect(o.status).toBe('SENT');
      expect(t.msg91.sendSms).toHaveBeenCalledWith('9876543210', 'dlt1', { var1: LINK, var2: 'Gold' }, { secretValues: [LINK] });
      expect(t.prisma.messageDeliveryReceipt.create).not.toHaveBeenCalled();
      expect(t.finalData()).toMatchObject({ status: 'SENT', receiptId: null });
    });

    describe('delivery receipt (DELIVERY_RECEIPTS_ENABLED=true, §10A)', () => {
      const prev = process.env.DELIVERY_RECEIPTS_ENABLED;
      beforeEach(() => {
        process.env.DELIVERY_RECEIPTS_ENABLED = 'true';
      });
      afterEach(() => {
        if (prev === undefined) delete process.env.DELIVERY_RECEIPTS_ENABLED;
        else process.env.DELIVERY_RECEIPTS_ENABLED = prev;
      });

      it('creates a QUEUED SMS receipt with a fresh crqid, sends WITH that crqid, marks it SENT and stores receiptId', async () => {
        const t = setup({ msg: { channel: 'SMS' } });
        const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
        expect(o.status).toBe('SENT');
        const data = t.prisma.messageDeliveryReceipt.create.mock.calls[0][0].data;
        expect(data).toMatchObject({ clientId: 'pladis', channel: 'SMS', eventKey: 'scratch.link', recipientPhone: '9876543210', status: 'QUEUED' });
        expect(data.crqid).toMatch(/^[0-9a-f]{32}$/);
        expect(JSON.stringify(data)).not.toContain('AbCdEf'); // never the link / token
        expect(t.msg91.sendSms).toHaveBeenCalledWith('9876543210', 'dlt1', { var1: LINK, var2: 'Gold' }, { crqid: data.crqid, secretValues: [LINK] });
        expect(t.prisma.messageDeliveryReceipt.updateMany).toHaveBeenCalledWith({
          where: { id: 'rcs1', status: 'QUEUED' },
          data: { status: 'SENT', sentAt: expect.any(Date), msg91RequestId: 'sms1' },
        });
        expect(t.finalData()).toMatchObject({ status: 'SENT', receiptId: 'rcs1', providerRequestId: 'sms1' });
      });

      it('a provider throw marks the receipt FAILED with the scrubbed reason and keeps receiptId', async () => {
        const t = setup({ msg: { channel: 'SMS' } });
        t.msg91.sendSms.mockRejectedValueOnce(new Error(`DLT refused ${LINK}`));
        const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
        expect(o).toMatchObject({ status: 'FAILED', error: 'DLT refused [link]' });
        expect(t.prisma.messageDeliveryReceipt.updateMany).toHaveBeenCalledWith({
          where: { id: 'rcs1', status: 'QUEUED' },
          data: { status: 'FAILED', failureReason: 'DLT refused [link]' },
        });
        expect(t.finalData()).toMatchObject({ status: 'FAILED', receiptId: 'rcs1' });
      });

      it('a receipt that cannot be written never blocks the SMS (sent without crqid)', async () => {
        const t = setup({ msg: { channel: 'SMS' } });
        t.prisma.messageDeliveryReceipt.create.mockRejectedValueOnce(new Error('table missing'));
        const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
        expect(o.status).toBe('SENT');
        expect(t.msg91.sendSms).toHaveBeenCalledWith('9876543210', 'dlt1', expect.any(Object), { secretValues: [LINK] });
        expect(t.finalData()).toMatchObject({ receiptId: null });
      });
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

    it('sendQueuedMessages (B1): sends an APPROVED row at once with the APPROVED total only; link ids are skipped', async () => {
      const approvedSettings = { ...settings, whatsapp: { ...settings.whatsapp, approved: { templateName: 'sc_ok', bodyVars: ['ref', 'totalAmount'] } } };
      const t = setup({
        msg: { kind: 'APPROVED', bodyVarsRef: { kind: 'approved' } },
        red: {
          campaign: { name: 'Pilot', endsAt: new Date(Date.now() - 86_400_000), settings: approvedSettings },
          cards: [
            { amountPaise: 1000n, approvalStatus: 'APPROVED', payoutStatus: 'NONE' },
            { amountPaise: 5000n, approvalStatus: 'REJECTED', payoutStatus: 'NONE' },
          ],
        },
      });
      t.prisma.scratchMessage.findMany.mockResolvedValueOnce([{ id: 'm1' }]);
      const out = await t.svc.sendQueuedMessages(['m1', 'link-row']);
      expect(out).toHaveLength(1);
      expect(out[0].status).toBe('SENT');
      expect(t.prisma.scratchMessage.findMany.mock.calls[0][0].where).toEqual({
        id: { in: ['m1', 'link-row'] },
        kind: { in: ['AMOUNT_REVEALED', 'APPROVED', 'CREDITED'] },
      });
      expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ templateName: 'sc_ok', bodyValues: ['SC-PL25-000001', '₹10.00'] }),
      );
      await expect(t.svc.sendQueuedMessages([])).resolves.toEqual([]);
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

    it('§10A: the final write failing AFTER an accepted send still records SENT + receiptId (no orphan receipt, no false FAILED)', async () => {
      const t = setup();
      t.prisma.scratchMessage.update.mockRejectedValueOnce(new Error('connection reset'));
      const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
      expect(t.notifications.sendTrackedWhatsappTemplate).toHaveBeenCalledTimes(1);
      expect(o).toMatchObject({ status: 'SENT' });
      expect(t.prisma.scratchMessage.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'm1', status: 'QUEUED' },
        data: expect.objectContaining({ status: 'SENT', receiptId: 'rc1', providerRequestId: 'req1', sentAt: expect.any(Date), error: null }),
      });
    });

    it('§10A: the final write failing after a provider-reported failure keeps that failure AND its receiptId', async () => {
      const t = setup();
      t.notifications.sendTrackedWhatsappTemplate.mockResolvedValueOnce({ receiptId: 'rc9', requestId: null, error: 'Template paused' });
      t.prisma.scratchMessage.update.mockRejectedValueOnce(new Error('connection reset'));
      const [o] = await t.svc.sendLinkMessages(['m1'], LINK);
      expect(o).toMatchObject({ status: 'FAILED', error: 'Template paused' });
      expect(t.prisma.scratchMessage.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'm1', status: 'QUEUED' },
        data: expect.objectContaining({ status: 'FAILED', error: 'Template paused', receiptId: 'rc9' }),
      });
    });
  });

  describe('§10A delivery-failure sweep (survives the shared receipt-retention job)', () => {
    it('copies terminal FAILED receipts onto SENT scratch rows, per tenant, guarded on status SENT', async () => {
      const t = setup();
      const prisma = t.prisma as unknown as Record<string, unknown>;
      prisma.$queryRaw = jest.fn().mockResolvedValue([
        { id: 'a1', clientId: 'pladis', receiptId: 'ra', failureReason: 'Number blocked' },
        { id: 'b1', clientId: 'bajaj', receiptId: 'rb', failureReason: null },
      ]);
      const n = await t.svc.sweepDeliveryFailures();
      expect(n).toBe(2);
      expect(t.prisma.scratchMessage.updateMany).toHaveBeenCalledWith({
        where: { clientId: 'pladis', id: { in: ['a1'] }, status: 'SENT' },
        data: { status: 'FAILED', error: 'Not delivered: Number blocked' },
      });
      expect(t.prisma.scratchMessage.updateMany).toHaveBeenCalledWith({
        where: { clientId: 'bajaj', id: { in: ['b1'] }, status: 'SENT' },
        data: { status: 'FAILED', error: 'Not delivered: the delivery report gave no reason' },
      });
      // The join is tenant-safe: a receipt only matches a scratch row of the SAME client.
      const sql = (prisma.$queryRaw as jest.Mock).mock.calls[0][0].join('?');
      expect(sql).toContain('d."clientId" = m."clientId"');
      expect(sql).toContain(`m.status = 'SENT'`);
      expect(sql).toContain(`d.status = 'FAILED'`);
    });

    it('never throws (a DB error is logged; the screens still read the receipt)', async () => {
      const t = setup();
      (t.prisma as unknown as Record<string, unknown>).$queryRaw = jest.fn().mockRejectedValue(new Error('db down'));
      await expect(t.svc.sweepDeliveryFailures()).resolves.toBe(0);
    });
  });
});
