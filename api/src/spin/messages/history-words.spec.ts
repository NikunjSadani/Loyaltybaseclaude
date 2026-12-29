import { Prisma } from '@prisma/client';
import { SPIN_CHANGE_ACTIONS } from '../core';
import { ACTION_WORDS, actionsOf, actionWords, changeLines, hasWords, HISTORY_GROUPS, type HistoryNames } from './history-words';

const NAMES: HistoryNames = { tiers: new Map([['t1', 'Gold']]), people: new Map([['s1', 'Ravi']]), prizes: new Map([['p1', 'Mixer']]) };
const lines = (before: unknown, after: unknown, action = 'CAMPAIGN_EDIT') => changeLines(action, before, after, NAMES).map((l) => [l.field, l.before, l.after]);

describe('wording is complete', () => {
  it('every action has its own text and a group, and each is found by exactly one group filter', () => {
    expect(Object.keys(ACTION_WORDS).sort()).toEqual([...SPIN_CHANGE_ACTIONS].sort());
    const texts = SPIN_CHANGE_ACTIONS.map((a) => ACTION_WORDS[a].text);
    expect(new Set(texts).size).toBe(texts.length);
    const finds = (a: string) =>
      HISTORY_GROUPS.filter((g) => {
        const f = actionsOf(g);
        return 'in' in f ? f.in.includes(a) : !f.notIn.includes(a);
      });
    for (const a of SPIN_CHANGE_ACTIONS) expect([a, finds(a)]).toEqual([a, [ACTION_WORDS[a].group]]);
    // Unknown: shown and filtered as SETUP, so it can always be found.
    expect(finds('GIFT_SWAPPED')).toEqual(['SETUP']);
    expect(actionWords('GIFT_SWAPPED', 'WIN', null)).toEqual({ text: 'Gift swapped', group: 'SETUP' });
    expect(actionWords('constructor', 'WIN', null).text).toBe('Constructor');
  });

  // Writers save columns under their own names, so a new column needs wording, or a place in the hidden list.
  it.each([
    ['campaign', Prisma.SpinCampaignScalarFieldEnum],
    ['tier', Prisma.SpinTierScalarFieldEnum],
    ['rule', Prisma.SpinRuleScalarFieldEnum],
    ['gift', Prisma.SpinPrizeScalarFieldEnum],
    ['outlet', Prisma.SpinEntryScalarFieldEnum],
    ['win', Prisma.SpinWinScalarFieldEnum],
    ['parcel', Prisma.SpinDispatchScalarFieldEnum],
  ])('every column of a %s has wording or is hidden on purpose', (_name, columns) => {
    expect(Object.keys(columns).filter((c) => !hasWords(c))).toEqual([]);
  });
});

describe('what the writers save', () => {
  it('campaign: look, templates, tax', () => {
    expect(
      lines(
        { look: { logoKey: 'spin-public/a/1.png', colours: { main: '#111111', text: '#000000' } }, templates: { otp: 'a', sentBack: null } },
        { look: { logoKey: 'spin-public/a/1.png', colours: { main: '#222222', text: '#000000' }, labels: { spinButton: 'Go' } }, templates: { otp: 'a', sentBack: 'tpl' } },
      ),
    ).toEqual([
      ['Colour "Main"', '#111111', '#222222'],
      ['Label "Spin button"', null, 'Go'],
      ['Message template "Sent back"', null, 'tpl'],
    ]);
    expect(lines({ logoKey: null }, { logoKey: 'spin-public/a/2.png' })).toEqual([['Logo', null, 'Image']]);
    expect(lines({ logoKey: 'spin-public/a/1.png' }, { logoKey: 'spin-public/a/2.png' })).toEqual([['Logo', 'Image', 'Image (changed)']]);
    expect(lines({ taxTreatment: null, taxDetails: null }, { taxTreatment: 'Gross up', taxDetails: { note: 'CA said so' } })).toEqual([
      ['Tax decision', null, 'Gross up'],
      ['Tax note', null, 'CA said so'],
    ]);
    expect(lines({ treatment: 'TDS 194R', note: 'a' }, { treatment: 'Gross up', note: 'b' }, 'CAMPAIGN_TAX')).toEqual([['Tax decision', 'TDS 194R', 'Gross up'], ['Tax note', 'a', 'b']]);
    expect(lines({ status: 'LIVE' }, { status: 'CLOSED', forfeited: 2, forfeitedWinIds: ['w1', 'w2'] })).toEqual([['Status', 'Live', 'Closed'], ['Winners who lost their gift', null, 2]]);
  });

  it('tier, win chance and gift', () => {
    expect(lines(null, { tierId: 't1', zoneName: 'North', winChanceBp: 550, cap: 3 })).toEqual([['Tier', null, 'Gold'], ['Zone', null, 'North'], ['Win chance', null, '5.5%'], ['Winner limit', null, 3]]);
    expect(lines({ valuePaise: '250000', stock: 5 }, { valuePaise: '12345650', stock: 6 })).toEqual([['Value', '₹2,500', '₹1,23,456.50'], ['Units', 5, 6]]);
    // A retired gift keeps its values, so they are not listed as cleared.
    expect(lines({ name: 'Mixer', stock: 5 }, { retiredAt: '2026-12-29T05:00:00.000Z' }, 'PRIZE_RETIRE')).toEqual([['No longer offered from', null, '2026-12-29T05:00:00.000Z']]);
    const deleted = { name: 'Gold', sortOrder: 0, colours: {}, rules: [{ tierId: 't1', zoneName: 'North', winChanceBp: 500, cap: 2 }] };
    expect(lines(deleted, { deleted: true }, 'TIER_EDIT')).toEqual([
      ['Name', 'Gold', null],
      ['Position in the list', 0, null],
      ['Deleted', null, true],
      ['Win chances and winner limits', 'North: win chance 5%, winner limit 2', null],
    ]);
    expect(actionWords('TIER_EDIT', 'TIER', { deleted: true }).text).toBe('Tier deleted');
  });

  it('outlet list', () => {
    expect(lines({ winChanceBp: 0, salesUserId: null }, { winChanceBp: null, salesUserId: 's1' })).toEqual([['Win chance', '0%', 'Tier and zone chance'], ['Employee', null, 'Ravi']]);
    expect(lines({ outletKey: 'M:9811111191', outletId: null, partnerId: null }, { outletKey: 'ID:O1', outletId: 'o1', partnerId: 'p' })).toEqual([['Linked to a registered outlet', null, 'Yes']]);
    expect(lines(null, { source: 'EXCEL', fileName: 'list.xlsx', spinsMode: 'ADD', created: 3, updated: 1, rejected: 0 }, 'LIST_UPLOAD')).toEqual([
      ['Taken from', null, 'Excel file'], ['File', null, 'list.xlsx'], ['Spins in the file', null, 'Added to the present spins'],
      ['Outlets added', null, 3], ['Outlets changed', null, 1], ['Rows rejected', null, 0],
    ]);
    expect(lines(null, { uploadType: 'OUTLETS', source: 'PICKER', fileName: null, rowsInFile: 12 }, 'UPLOAD_DISCARD')).toEqual([['Upload', null, 'Outlet list'], ['Taken from', null, 'Registered outlets'], ['Rows in the file', null, 12]]);
    expect(lines(null, { uploadType: 'OUTCOME', fileName: 'd.xlsx', rowsInFile: 3 }, 'UPLOAD_DISCARD')).toEqual([['Upload', null, 'Outcomes'], ['File', null, 'd.xlsx'], ['Rows in the file', null, 3]]);
    expect(lines({ termsHash: 'h1', termsMobile: '9811111191', termsAcceptedAt: '2026-12-01T00:00:00.000Z' }, { termsHash: 'h2', termsMobile: '9811111192', termsAcceptedAt: '2026-12-02T00:00:00.000Z' }, 'TERMS_REPLACED')).toEqual([
      ['Terms accepted at', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z'],
    ]);
  });

  it('claim and delivery', () => {
    const image = (key: string, label: string) => ({ key: `spin-private/a/${key}`, label });
    expect(
      lines(
        { city: 'Pune', panImageKey: 'spin-private/a/1.jpg', otherImages: [image('x', 'Shop')], prizeId: null, claimStatus: 'CHECKED' },
        { city: 'Pune', panImageKey: 'spin-private/a/2.jpg', otherImages: [image('y', 'Shop')], prizeId: 'p1', claimStatus: 'SUBMITTED' },
      ),
    ).toEqual([['Gift', null, 'Mixer'], ['Claim', 'Checked', 'Submitted'], ['PAN card photo', 'Photo', 'Photo (changed)'], ['Other image', null, 'Replaced']]);
    // 18:30 UTC is the next day in India.
    expect(lines(null, { dispatchedAt: '2026-12-28T18:30:00.000Z', outcome: 'FAILED', failedParcel: 'LOST', proofKeys: ['a', 'b'] })).toEqual([
      ['Sent on', null, '29 Dec 2026'], ['Proof files', null, 2], ['Outcome', null, 'Not delivered'], ['Failed parcel', null, 'Lost'],
    ]);
    // As spin-claims.service.ts and spin-delivery.service.ts write them.
    expect(lines({ otherImages: ['Shop'] }, { otherImages: ['Shop', 'Bill'] }, 'CLAIM_EDIT')).toEqual([['Other images', 'Shop', 'Shop, Bill']]);
    // Only the labels are saved, and only when an image changed: the same labels mean one was replaced.
    expect(lines({ otherImages: ['Shop'] }, { otherImages: ['Shop'] }, 'CLAIM_EDIT')).toEqual([['Other image', null, 'Replaced']]);
    expect(lines({ otherImages: ['Shop', 'Bill'] }, { otherImages: ['Bill', 'Shop'] }, 'CLAIM_EDIT')).toEqual([['Other image', null, 'Replaced']]);
    expect(lines({ otherImages: [] }, { otherImages: [] }, 'CLAIM_EDIT')).toEqual([]);
    expect(lines({ panSource: 'OUTLET' }, { panSource: 'KYC' }, 'CLAIM_EDIT')).toEqual([['PAN taken from', 'The outlet', 'Approved KYC']]);
    expect(lines({}, { panSource: 'KYC' }, 'CLAIM_EDIT')).toEqual([['PAN taken from', null, 'Approved KYC']]);
    expect(
      lines({ fulfilmentStatus: 'NOT_SENT' }, { fulfilmentStatus: 'DISPATCHED', attemptNo: 1, giftName: 'Mixer', isReplacement: false, courier: 'BlueDart', trackingNumber: null, dispatchedOn: '2026-12-29', uploadId: 'u1' }, 'DISPATCH_CREATE'),
    ).toEqual([['Gift', null, 'Mixer'], ['Delivery', 'Not sent', 'On the way'], ['Parcel number', null, 1], ['Another unit, because the last one was lost', null, false], ['Courier', null, 'BlueDart'], ['Sent on', null, '29 Dec 2026']]);
    expect(lines({ fulfilmentStatus: 'DISPATCHED' }, { fulfilmentStatus: 'FAILED', outcomeOn: '2026-12-29', outcomeNote: 'Shop shut', proofFiles: 0, uploadId: null }, 'DISPATCH_OUTCOME')).toEqual([
      ['Delivery', 'On the way', 'Not delivered'], ['Proof files', null, 0], ['Outcome date', null, '29 Dec 2026'], ['Note on the outcome', null, 'Shop shut'],
    ]);
    expect(lines(null, { kind: 'OLD', label: 'Earlier PAN card photo' }, 'PAN_PHOTO_VIEW')).toEqual([['File', null, 'Earlier PAN card photo'], ['Kind of file', null, 'Earlier file']]);
    expect(actionWords('PAN_PHOTO_VIEW', 'WIN', null).text).toBe('PAN card photo opened');
  });
});

describe('the terms an outlet agreed to', () => {
  const at = '2026-12-01T00:00:00.000Z';
  it('are named as such on a claim; on a campaign it is the PAN wording', () => {
    expect(lines({ consentText: null }, { consentText: 'I agree.' }, 'CLAIM_EDIT')).toEqual([['Terms agreed to', null, 'I agree.']]);
    expect(lines({ consentText: null }, { consentText: 'I agree.' })).toEqual([['PAN wording', null, 'I agree.']]);
  });

  it('are shortened after a whole word, and a change further down is still said', () => {
    const terms = 'One gift for each outlet.\n\n'.repeat(100);
    const [[, before, after]] = lines({ consentText: `${terms}A` }, { consentText: `${terms}B` }, 'CLAIM_EDIT') as string[][];
    expect(before).toMatch(/^One gift for each outlet\. One gift .*(One|gift|for|each|outlet\.)… \(shortened\)$/);
    expect(before.length).toBeLessThan(230);
    expect(after).toBe(`${before} (changed)`);
    const unbroken = lines({}, { consentText: 'x'.repeat(5000) }, 'CLAIM_EDIT')[0][2] as string;
    expect(unbroken.length).toBeLessThan(230);
  });

  it('an older row that does not hold them afterwards does not say they were emptied', () => {
    expect(lines({ city: 'Pune', consentAt: at, consentText: 'I agree.' }, { city: 'Nashik' }, 'CLAIM_EDIT')).toEqual([['City', 'Pune', 'Nashik']]);
    // Really emptied: the row says so itself.
    expect(lines({ consentText: 'I agree.' }, { consentText: null }, 'CLAIM_EDIT')).toEqual([['Terms agreed to', 'I agree.', null]]);
    expect(lines({ consentAt: at, consentText: 'I agree.', panSource: 'KYC' }, { consentAt: at, consentText: 'I agree.', panSource: 'KYC' }, 'CLAIM_EDIT')).toEqual([]);
  });
});

describe('something unknown', () => {
  it('is readable, never raw JSON', () => {
    expect(lines({ giftWrap: null }, { giftWrap: { paper: 'red' }, boxes: [1, 2], parts: [{ a: 1 }], isLate: true })).toEqual([
      ['Gift wrap', null, 'Details not shown'], ['Boxes', null, '1, 2'], ['Parts', null, '1 item(s)'], ['Is late', null, true],
    ]);
    for (const odd of ['text', 5, ['a'], true]) expect(changeLines('X', odd, odd, NAMES)).toEqual([]);
  });

  it('never shows a storage key, a hash or an internal id', () => {
    const hash = 'a'.repeat(64);
    const text = JSON.stringify(lines(null, { sealKey: 'spin-private/a/k.jpg', phoneHash: hash, helperId: 'cuid1', paper: 'spin-private/a/k.jpg', mark: hash, files: ['kyc/a/2026/x.jpg'] }));
    for (const secret of ['spin-private', hash, 'cuid1', 'kyc/']) expect(text).not.toContain(secret);
    expect(text).toContain('Seal');
    expect(text).toContain('Paper');
  });
});
