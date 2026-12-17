import { BadRequestException, ConflictException, ForbiddenException, HttpException } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ScratchRedemptionAdminService, ALREADY_DELETED_MESSAGE, editMessage, NOTHING_TO_CHANGE_MESSAGE, payloadHashOf, REQUEST_REUSED_MESSAGE } from './redemption-admin.service';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchRedemptionAdminController } from './redemption-admin.controller';
import { REDEMPTION_ADMIN_ROLE_MESSAGE } from './redemption-admin.rules';

const gifsy: JwtPayload = { sub: 'u-gifsy', role: 'GIFSY_ADMIN', clientId: 'T1', assumed: true } as JwtPayload;
const REQ = '3f1c2a9e-0b7d-4f7e-9a51-2a0c4b9d1e77';

const redRow = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  clientId: 'T1',
  campaignId: 'c1',
  ref: 'SC-PL25-000001',
  createdAt: new Date('2026-12-10T05:00:00Z'),
  outletId: 'o1',
  clubId: 'k1',
  outletMobile: '9800000001',
  casesBefore: { toString: () => '0' },
  casesAfter: { toString: () => '25' },
  cardCount: 2,
  outletProgress: 'SCRATCHED',
  upiIdSnapshot: null,
  linkSendCount: 1,
  redeemedBySalesUserId: 'su1',
  deletedAt: null,
  deletedById: null,
  deleteReason: null,
  club: { id: 'k1', name: 'Silver', capPerOutlet: 3 },
  outlet: { id: 'o1', outletCode: '100001', outletCodeKey: '100001', name: 'Ravi Kirana', beatName: null, tdsSameAsOutletId: null, upiId: null },
  redeemedBySalesUser: { id: 'su1', employeeCode: 'E1', deletedAt: null, user: { name: 'Ravi Kumar', role: 'SALES_ISR' } },
  ...over,
});

function build(over: { red?: Record<string, unknown> | null; change?: unknown; cards?: unknown[]; lines?: unknown[]; tds?: number } = {}) {
  const prisma = {
    scratchCampaign: { findFirst: jest.fn(async () => ({ id: 'c1', code: 'PL25', settings: {}, outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null })) },
    scratchRedemption: {
      findFirst: jest.fn(async () => (over.red === null ? null : redRow(over.red))),
      aggregate: jest.fn(async () => ({ _count: { _all: 0 }, _max: { casesAfter: null }, _sum: { cardCount: null } })),
    },
    scratchRedemptionChange: { findUnique: jest.fn(async () => over.change ?? null) },
    scratchCard: { findMany: jest.fn(async () => over.cards ?? [{ id: 'k1', payoutStatus: 'NONE', currentExportId: null, offPortalPaymentId: null, tdsRecordedAt: null, tdsVoidedAt: null, utr: null, paidAt: null }]) },
    scratchPayoutExportCard: { findMany: jest.fn(async () => over.lines ?? []) },
    scratchTdsEvent: { count: jest.fn(async () => over.tds ?? 0) },
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true } })) },
    scratchOutlet: {
      findFirst: jest.fn(async () => ({ id: 'o1', upiKey: null, upiCaptureMethod: null, cumulativeCases: { toString: () => '25' }, cardsIssued: 2 })),
    },
    user: { findFirst: jest.fn(async () => null) },
    $transaction: jest.fn(async () => {
      throw new Error('transaction must not be reached in this test');
    }),
  };
  const svc = new ScratchRedemptionAdminService(prisma as never, { sendLinkMessages: jest.fn() } as never);
  return { svc, prisma };
}

const msgOf = (e: unknown) => ((e as HttpException).getResponse() as { message: string }).message;
const fieldOf = (e: unknown) => ((e as HttpException).getResponse() as { details?: { field?: unknown } }).details?.field;

describe('ScratchRedemptionAdminService — who', () => {
  it.each(['GIFSY_STAFF', 'CLIENT_ADMIN', 'MIS_USER', 'SALES_ISR', 'SALES_ASM', 'SALES_HO', 'ZONAL_ADMIN'])('%s is refused (403) on every action', async (role) => {
    const { svc, prisma } = build();
    const u = { ...gifsy, role } as JwtPayload;
    for (const call of [() => svc.manage(u, 'c1', 'r1'), () => svc.remove(u, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ }), () => svc.edit(u, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ, mobile: '9800000002' })]) {
      const e = await call().catch((x) => x);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(msgOf(e)).toBe(REDEMPTION_ADMIN_ROLE_MESSAGE);
    }
    expect(prisma.scratchRedemption.findFirst).not.toHaveBeenCalled();
  });
  it('an un-assumed Gifsy admin is told to pick a brand first (400)', async () => {
    const { svc } = build();
    await expect(svc.manage({ ...gifsy, assumed: false } as JwtPayload, 'c1', 'r1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.manage({ ...gifsy, clientId: undefined } as unknown as JwtPayload, 'c1', 'r1')).rejects.toBeInstanceOf(BadRequestException);
  });
  it('tenant = the JWT client: the redemption is loaded by (id, clientId, campaignId)', async () => {
    const { svc, prisma } = build();
    await svc.manage(gifsy, 'c1', 'r1');
    expect(prisma.scratchRedemption.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r1', clientId: 'T1', campaignId: 'c1' } }));
  });
});

describe('ScratchRedemptionAdminService — manage (what the dialogs show)', () => {
  it('unlocked: the confirm text names the cards and the rep', async () => {
    const { svc } = build();
    const m = await svc.manage(gifsy, 'c1', 'r1');
    expect(m.locked).toBe(false);
    expect(m.lockedMessage).toBeNull();
    expect(m.deletePreview).toMatchObject({ cardCount: 2, repName: 'Ravi Kumar', text: "2 cards go back to Ravi Kumar; the outlet's link stops working." });
    // Its only live redemption ⇒ club + mobile link cleared (no UPI on the outlet here); no scratch / approval yet.
    expect(m.deletePreview.lines).toEqual([
      '2 cards go back to Ravi Kumar; they can be given again.',
      "The outlet's club and mobile link are cleared.",
      "The outlet is NOT sent any message; its link will just say it's no longer valid.",
      'The outlet can be given cards again.',
      'This cannot be undone.',
    ]);
    expect(m.impact).toEqual({ scratched: { cards: 0, amountPaise: 0 }, approved: { cards: 0, amountPaise: 0 }, rejected: { cards: 0 }, bindingCleared: true, upiCleared: false, redeemAgainBlocked: null });
    expect(m.redemption.outletProgress).toBe('SCRATCHED');
    expect(m.redemption).toMatchObject({ mobile: '9800000001', rep: { name: 'Ravi Kumar' }, deleted: null });
    expect(m.upiCorrection).toEqual({ outletId: 'o1', outletCode: '100001', upiId: null });
  });
  it('locked: names the payment file and its date', async () => {
    const { svc } = build({
      cards: [{ id: 'k1', payoutStatus: 'EXPORTED', currentExportId: 'e1', offPortalPaymentId: null, tdsRecordedAt: null, tdsVoidedAt: null, utr: null, paidAt: null }],
      lines: [{ export: { seq: 3, createdAt: new Date('2026-12-12T06:00:00Z') } }],
    });
    const m = await svc.manage(gifsy, 'c1', 'r1');
    expect(m.locked).toBe(true);
    expect(m.lockedMessage).toMatch(/^Locked — card\(s\) already in payment file PAY-PL25-3 \(12 Dec 2026\)/);
    expect(m.paymentFiles).toEqual([{ code: 'PAY-PL25-3', createdAt: new Date('2026-12-12T06:00:00Z') }]);
  });
  it('a removed rep is named as removed', async () => {
    const { svc } = build({ red: { redeemedBySalesUser: { id: 'su1', employeeCode: 'E1', deletedAt: new Date(), user: { name: 'Ravi', role: 'SALES_ISR' } } } });
    expect((await svc.manage(gifsy, 'c1', 'r1')).deletePreview.repName).toBe('Ravi (removed)');
  });
});

describe('ScratchRedemptionAdminService — refusals before anything is written', () => {
  it('reason is required (5+ characters) — next to the Reason field', async () => {
    const { svc } = build();
    for (const reason of [undefined, '', 'abc']) {
      const e = await svc.remove(gifsy, 'c1', 'r1', { reason, requestId: REQ }).catch((x) => x);
      expect(e).toBeInstanceOf(BadRequestException);
      expect(fieldOf(e)).toBe('reason');
    }
  });
  it('a missing / malformed request id is refused (never a non-idempotent write)', async () => {
    const { svc } = build();
    await expect(svc.remove(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: 'x' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.edit(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: undefined, mobile: '9800000002' })).rejects.toBeInstanceOf(BadRequestException);
  });
  it('an already deleted redemption ⇒ 409, nothing changes', async () => {
    const { svc, prisma } = build({ red: { deletedAt: new Date() } });
    const e = await svc.remove(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ }).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(msgOf(e)).toBe(ALREADY_DELETED_MESSAGE);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('edit: nothing changed (same mobile, no outlet) ⇒ 400 with plain words', async () => {
    const { svc, prisma } = build();
    const e = await svc.edit(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ, mobile: '98000 00001' }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(msgOf(e)).toBe(NOTHING_TO_CHANGE_MESSAGE);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('edit: a malformed mobile is shown next to Mobile', async () => {
    const { svc } = build();
    const e = await svc.edit(gifsy, 'c1', 'r1', { reason: 'wrong mobile', requestId: REQ, mobile: '12345' }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(fieldOf(e)).toBe('mobile');
  });
  it('edit: two outlet targets at once are refused', async () => {
    const { svc } = build();
    const e = await svc.edit(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ, outletId: 'o2', outletCode: '100002' }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(fieldOf(e)).toBe('outlet');
  });
  it('edit to a NEW outlet: the outlet name follows THIS client\'s "Outlet name is free text" switch (owner 2026-12-16; OFF by default)', async () => {
    const body = { reason: 'wrong outlet', requestId: REQ, newOutletName: 'Sharma (Main)\n#2 @Gate+1', newOutletBeat: 'Mon' };
    const off = build();
    off.prisma.client.findUnique = jest.fn(async () => ({ features: { scratchCards: true, scratchOutletMapping: true } }));
    const e = await off.svc.edit(gifsy, 'c1', 'r1', body).catch((x) => x);
    expect((e as HttpException).getStatus()).toBe(422);
    expect(fieldOf(e)).toBe('newOutletName');
    expect(msgOf(e)).toMatch(/only letters, numbers/);
    // ON: the name passes the check (the edit then goes on to its transaction — not reached in this unit test).
    const on = build();
    on.prisma.client.findUnique = jest.fn(async () => ({ features: { scratchCards: true, scratchOutletMapping: true, scratchFreeOutletName: true } }));
    const ok = await on.svc.edit(gifsy, 'c1', 'r1', body).catch((x) => x);
    expect(ok).not.toBeInstanceOf(HttpException);
    expect((ok as Error).message).toBe('transaction must not be reached in this test');
    expect(on.prisma.client.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'T1' } }));
    // ON, 101 characters ⇒ the clear 100-character refusal next to the name.
    const long = await on.svc.edit(gifsy, 'c1', 'r1', { ...body, newOutletName: 'x'.repeat(101), requestId: '4f1c2a9e-0b7d-4f7e-9a51-2a0c4b9d1e77' }).catch((x) => x);
    expect(fieldOf(long)).toBe('newOutletName');
    expect(msgOf(long)).toBe('The outlet name is longer than 100 characters — shorten it.');
  });
});

describe('ScratchRedemptionAdminService — idempotency (client request id)', () => {
  it('a repeat of the same delete returns the first result (replayed), no second transaction', async () => {
    const first = { replayed: false, ref: 'SC-PL25-000001', cardsReturned: 2, returnedTo: 'Ravi Kumar', messagesCancelled: 0, message: 'done' };
    const payloadHash = payloadHashOf({ kind: 'DELETE', redemptionId: 'r1', reason: 'wrong outlet' });
    const { svc, prisma } = build({ change: { redemptionId: 'r1', kind: 'DELETE', after: { response: first }, payloadHash } });
    await expect(svc.remove(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ })).resolves.toEqual({ ...first, replayed: true });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('the key reused for ANOTHER redemption or kind ⇒ a loud 409, never a silent replay', async () => {
    const { svc } = build({ change: { redemptionId: 'r9', kind: 'DELETE', after: { response: {} }, payloadHash: 'x' } });
    const e = await svc.remove(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ }).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(msgOf(e)).toBe(REQUEST_REUSED_MESSAGE);
    const { svc: s2 } = build({ change: { redemptionId: 'r1', kind: 'DELETE', after: { response: {} }, payloadHash: 'x' } });
    await expect(s2.edit(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ, mobile: '9800000002' })).rejects.toBeInstanceOf(ConflictException);
  });
  it('the SAME key with a DIFFERENT payload (another reason) ⇒ 409, never the first result', async () => {
    const payloadHash = payloadHashOf({ kind: 'DELETE', redemptionId: 'r1', reason: 'wrong outlet' });
    const { svc } = build({ change: { redemptionId: 'r1', kind: 'DELETE', after: { response: { ref: 'x' } }, payloadHash } });
    const e = await svc.remove(gifsy, 'c1', 'r1', { reason: 'another reason', requestId: REQ }).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(msgOf(e)).toBe(REQUEST_REUSED_MESSAGE);
  });
  it('the replay lookup runs only AFTER the tenant / campaign / redemption check (another tenant never sees a replay)', async () => {
    const { svc, prisma } = build({ red: null, change: { redemptionId: 'r1', kind: 'DELETE', after: { response: {} }, payloadHash: 'x' } });
    await expect(svc.remove(gifsy, 'c1', 'r1', { reason: 'wrong outlet', requestId: REQ })).rejects.toThrow(/not found/i);
    expect(prisma.scratchRedemptionChange.findUnique).not.toHaveBeenCalled();
  });
});

describe('ScratchRedemptionAdminController — pinned guard + role metadata', () => {
  it('ScratchFeatureGuard on the controller; GIFSY_ADMIN only on every route', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchRedemptionAdminController)).toContain(ScratchFeatureGuard);
    expect(Reflect.getMetadata(ROLES_KEY, ScratchRedemptionAdminController)).toEqual(['GIFSY_ADMIN']);
    for (const m of ['manage', 'remove', 'edit'] as const) {
      const own = Reflect.getMetadata(ROLES_KEY, (ScratchRedemptionAdminController.prototype as unknown as Record<string, object>)[m]);
      expect(own === undefined || JSON.stringify(own) === JSON.stringify(['GIFSY_ADMIN'])).toBe(true);
    }
  });
});

describe('editMessage — built after the send, never claims a send that did not happen', () => {
  const base = { ref: 'SC-1', lines: ['Mobile 1 → 2'], mobileChanged: true, upiMoved: false };
  it.each([
    [{ linkNotSent: 'CAMPAIGN_CLOSED' as const, link: null }, /Mobile updated\. No link sent — the campaign is closed\./],
    [{ linkNotSent: null, link: null, linkPending: true }, /being sent to the new number — the outcome is not known yet\. Check the link’s delivery/],
    [{ linkNotSent: 'ALL_SCRATCHED' as const, link: null }, /No link sent — the outlet has already scratched every card\./],
    [{ linkNotSent: null, link: { channels: ['WHATSAPP', 'SMS'] as Array<'WHATSAPP' | 'SMS'>, allSent: true, failures: [] } }, /A new link was sent to the new number/],
    [{ linkNotSent: null, link: { channels: ['WHATSAPP', 'SMS'] as Array<'WHATSAPP' | 'SMS'>, allSent: false, failures: [{ channel: 'SMS', status: 'FAILED', error: 'DLT' }] } }, /on WHATSAPP only — SMS NOT sent \(DLT\)/],
    [{ linkNotSent: null, link: { channels: ['WHATSAPP'] as Array<'WHATSAPP' | 'SMS'>, allSent: false, failures: [{ channel: 'WHATSAPP', status: 'FAILED', error: 'x' }] } }, /could NOT be sent/],
  ])('%#', (o, re) => {
    const m = editMessage({ ...base, ...o });
    expect(m).toMatch(re);
    if (!(o.link && o.link.allSent)) expect(m).not.toMatch(/was sent to the new number/);
  });
});
