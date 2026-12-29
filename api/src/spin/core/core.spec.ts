/** Spin-the-Wheel pure rules, with their boundaries (SPIN-WHEEL-MODULE-PLAN.md §7, §8, §14). */
import type { SpinClaimStatus, SpinFulfilmentStatus } from '@prisma/client';
import {
  applyChanges,
  checkCampaignAction,
  checkCapEdit,
  checkChance,
  checkChooseUnit,
  checkClaimStep,
  checkDatesEdit,
  checkFulfilmentStep,
  checkReplacementUnit,
  checkRetireGift,
  checkSpinsEdit,
  checkStockEdit,
  checkTierZoneEdit,
  decideSpin,
  effectiveCampaignState,
  effectiveClaimStatus,
  endIsAhead,
  idOutletKey,
  isCampaignStopped,
  missingClaimDetails,
  mobileOutletKey,
  normaliseCampaignCode,
  normaliseSpinMobile,
  recheckNeeded,
  spinOutletIdentity,
  storedClaimStatusesFor,
  switchOnGaps,
  textKeyOf,
  tierStock,
  type PrizeStock,
  type SpinCampaignTimes,
  type SpinClaimDetails,
  type SpinDrawInput,
  type SwitchOnInput,
} from './index';

const NOW = new Date();
const HOUR = 3_600_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const START = at(-HOUR);
const END = at(HOUR);
const live: SpinCampaignTimes = { status: 'LIVE', startAt: START, endAt: END, closedAt: null };
const paused: SpinCampaignTimes = { ...live, status: 'PAUSED' };
const draft: SpinCampaignTimes = { ...live, status: 'DRAFT' };
const closed: SpinCampaignTimes = { ...live, status: 'CLOSED', closedAt: at(-1) };
const ended: SpinCampaignTimes = { ...live, endAt: NOW };
const gift = (id: string, stock: number, reserved = 0, retired = false): PrizeStock => ({ id, stock, reserved, retiredAt: retired ? NOW : null });
const reasonsOf = (r: { ok: boolean }): string => (r.ok ? '' : (r as unknown as { reasons: string[] }).reasons.join(' | '));

describe('campaign state', () => {
  it('the end instant itself is stopped; one millisecond before is not', () => {
    expect(isCampaignStopped(live, new Date(END.getTime() - 1))).toBe(false);
    expect(isCampaignStopped(live, END)).toBe(true);
    expect(effectiveCampaignState(live, true, new Date(END.getTime() - 1))).toBe('LIVE');
    expect(effectiveCampaignState(live, true, END)).toBe('STOPPED');
  });

  it('the start instant is open; one millisecond before is not', () => {
    expect(effectiveCampaignState(live, true, START)).toBe('LIVE');
    expect(effectiveCampaignState(live, true, new Date(START.getTime() - 1))).toBe('NOT_STARTED');
  });

  it('the stop beats pause and the wheel switch; the switch acts as a pause', () => {
    for (const status of ['LIVE', 'PAUSED'] as const) {
      expect(effectiveCampaignState({ ...live, status }, false, END)).toBe('STOPPED');
    }
    expect(effectiveCampaignState(closed, true, NOW)).toBe('STOPPED');
    expect(effectiveCampaignState(live, false, NOW)).toBe('MODULE_OFF');
    expect(effectiveCampaignState(paused, true, NOW)).toBe('PAUSED');
    expect(effectiveCampaignState(draft, true, NOW)).toBe('DRAFT');
    expect(effectiveCampaignState({ status: 'DRAFT', startAt: null, endAt: null, closedAt: null }, true, NOW)).toBe('DRAFT');
  });

  it('a draft is never stopped by its end date, only by being closed', () => {
    for (const now of [new Date(END.getTime() - 1), END, new Date(END.getTime() + 1)]) {
      expect(isCampaignStopped(draft, now)).toBe(false);
      expect(effectiveCampaignState(draft, true, now)).toBe('DRAFT');
      expect(isCampaignStopped({ ...draft, closedAt: NOW }, now)).toBe(true);
    }
    expect(effectiveCampaignState({ ...draft, closedAt: NOW }, true, NOW)).toBe('STOPPED');
    expect(effectiveClaimStatus('WON', draft, END)).toBe('WON');
  });

  it('going live needs an end still ahead, to the millisecond', () => {
    const lastMs = new Date(END.getTime() - 1);
    expect([endIsAhead(draft, lastMs), endIsAhead(draft, END), endIsAhead({ endAt: null }, NOW)]).toEqual([true, false, false]);
    expect(checkCampaignAction('GO_LIVE', draft, lastMs)).toMatchObject({ ok: true, next: 'LIVE' });
    expect(reasonsOf(checkCampaignAction('GO_LIVE', draft, END))).toContain('end date in the future');
    expect(checkCampaignAction('CLOSE', draft, END)).toMatchObject({ ok: true, next: 'CLOSED' });
  });

  it('no action, from any status, before or after the end, leads back to DRAFT', () => {
    for (const status of ['DRAFT', 'LIVE', 'PAUSED', 'CLOSED'] as const) {
      for (const action of ['GO_LIVE', 'PAUSE', 'RESUME', 'CLOSE'] as const) {
        for (const now of [NOW, END]) {
          for (const closedAt of [null, NOW]) {
            const r = checkCampaignAction(action, { ...live, status, closedAt }, now);
            if (r.ok) expect(['LIVE', 'PAUSED', 'CLOSED']).toContain(r.next);
          }
        }
      }
    }
  });

  it('actions: nothing re-opens a stopped campaign; Close works after the end, but once', () => {
    expect(checkCampaignAction('GO_LIVE', draft, NOW)).toMatchObject({ ok: true, next: 'LIVE' });
    expect(checkCampaignAction('PAUSE', live, NOW)).toMatchObject({ ok: true, next: 'PAUSED' });
    expect(checkCampaignAction('RESUME', paused, NOW)).toMatchObject({ ok: true, next: 'LIVE' });
    expect(checkCampaignAction('RESUME', live, NOW).ok).toBe(false);
    expect(checkCampaignAction('RESUME', paused, END).ok).toBe(false);
    expect(checkCampaignAction('GO_LIVE', draft, END).ok).toBe(false);
    expect(checkCampaignAction('CLOSE', live, END)).toMatchObject({ ok: true, next: 'CLOSED' });
    expect(checkCampaignAction('CLOSE', closed, NOW).ok).toBe(false);
  });
});

describe('effective claim status', () => {
  it('only a stored WON turns into FORFEITED, exactly at the stop', () => {
    expect(effectiveClaimStatus('WON', live, new Date(END.getTime() - 1))).toBe('WON');
    expect(effectiveClaimStatus('WON', live, END)).toBe('FORFEITED');
    expect(effectiveClaimStatus('WON', closed, NOW)).toBe('FORFEITED');
    expect(effectiveClaimStatus('WON', paused, NOW)).toBe('WON');
    for (const s of ['CHOSEN', 'SUBMITTED', 'CHECKED', 'SENT_BACK', 'CANCELLED', 'FORFEITED'] as const) {
      expect(effectiveClaimStatus(s, closed, NOW)).toBe(s);
    }
  });

  it('Prisma filters agree with it', () => {
    const all: SpinClaimStatus[] = ['WON', 'CHOSEN', 'SUBMITTED', 'CHECKED', 'SENT_BACK', 'FORFEITED', 'CANCELLED'];
    for (const c of [live, closed]) {
      for (const wanted of all) {
        expect(storedClaimStatusesFor(wanted, c, NOW).sort()).toEqual(all.filter((s) => effectiveClaimStatus(s, c, NOW) === wanted).sort());
      }
    }
  });
});

describe('keys', () => {
  it('IDs match whatever the case and outer spaces', () => {
    const keys = ['ab-12c', ' AB-12C ', 'Ab-12c'].map((outletId) => spinOutletIdentity({ outletId, mobile: '9876543210' }));
    for (const k of keys) expect(k).toMatchObject({ outletKey: 'ID:AB-12C' });
    expect(keys[1]).toMatchObject({ outletCode: 'AB-12C' });
    expect(spinOutletIdentity({ outletId: 100234, mobile: 9876543210 })).toEqual({ outletKey: 'ID:100234', outletCode: '100234', mobile: '9876543210' });
  });

  it('no ID (null, undefined, blank) falls back to the mobile', () => {
    for (const outletId of [null, undefined, '', '   ']) {
      expect(spinOutletIdentity({ outletId, mobile: '+91 98765 43210' })).toEqual({ outletKey: 'M:9876543210', outletCode: null, mobile: '9876543210' });
    }
    expect(() => idOutletKey('  ')).toThrow();
    expect(() => mobileOutletKey('+919876543210')).toThrow();
  });

  it('mobiles: prefixes are dropped, bad or missing ones refused even with an ID', () => {
    for (const raw of ['9876543210', '+919876543210', '09876543210', '98765-43210', 9876543210]) {
      expect(normaliseSpinMobile(raw)).toEqual({ mobile: '9876543210' });
    }
    for (const raw of ['5876543210', '987654321', 'abc']) expect(normaliseSpinMobile(raw)).toHaveProperty('error');
    for (const raw of [null, undefined, ' ']) expect(normaliseSpinMobile(raw)).toEqual({ error: 'Mobile is required' });
    expect(spinOutletIdentity({ outletId: 'A1', mobile: null })).toHaveProperty('error');
  });

  it('tier / zone names and campaign codes', () => {
    expect(textKeyOf('  North   East ')).toBe(textKeyOf('north east'));
    expect(normaliseCampaignCode(' Diwali-26 ')).toEqual({ code: 'diwali-26' });
    for (const bad of ['a', '-ab', 'a b', 'a/b', 'x'.repeat(41)]) expect(normaliseCampaignCode(bad)).toHaveProperty('error');
  });
});

describe('win decision', () => {
  const base: SpinDrawInput = { alreadyWon: false, ownChanceBp: null, ruleChanceBp: 2500, cap: 5, winners: 0, free: 5, unchosen: 0 };
  const roll = (n: number) => ({ randomInt: jest.fn(() => n) });

  it('wins strictly below the chance', () => {
    expect(decideSpin(base, roll(2499))).toEqual({ result: 'WIN', forcedLoss: false, lossReason: null, chanceBp: 2500 });
    expect(decideSpin(base, roll(2500))).toMatchObject({ result: 'LOSE', forcedLoss: false, lossReason: 'CHANCE' });
  });

  it('0% never wins and 100% always wins, at both ends of the roll', () => {
    expect(decideSpin({ ...base, ruleChanceBp: 0 }, roll(0)).result).toBe('LOSE');
    expect(decideSpin({ ...base, ruleChanceBp: 10_000 }, roll(9999)).result).toBe('WIN');
  });

  it("the outlet's own chance wins over the rule, and its 0 is a real 0", () => {
    expect(decideSpin({ ...base, ruleChanceBp: 10_000, ownChanceBp: 0 }, roll(0))).toMatchObject({ result: 'LOSE', chanceBp: 0 });
    expect(decideSpin({ ...base, ruleChanceBp: 0, ownChanceBp: 10_000 }, roll(9999)).result).toBe('WIN');
  });

  it('already won, cap full and no spare gift all lose without drawing', () => {
    const sure = { ...base, ruleChanceBp: 10_000 };
    const cases: Array<[Partial<SpinDrawInput>, string, boolean]> = [
      [{ alreadyWon: true, winners: 5 }, 'ALREADY_WON', true],
      [{ winners: 5 }, 'CAP_FULL', false],
      [{ free: 2, unchosen: 2 }, 'NO_STOCK', false],
      [{ free: 0, unchosen: 0 }, 'NO_STOCK', false],
    ];
    for (const [over, lossReason, forcedLoss] of cases) {
      const rng = roll(0);
      expect(decideSpin({ ...sure, ...over }, rng)).toMatchObject({ result: 'LOSE', lossReason, forcedLoss });
      expect(rng.randomInt).not.toHaveBeenCalled();
    }
    expect(decideSpin({ ...sure, winners: 4, free: 3, unchosen: 2 }, roll(0)).result).toBe('WIN');
  });

  it('refuses an impossible chance, and the default random source works', () => {
    for (const bad of [-1, 10_001, 12.5, NaN]) expect(() => decideSpin({ ...base, ruleChanceBp: bad })).toThrow();
    let wins = 0;
    for (let i = 0; i < 4000; i++) if (decideSpin({ ...base, ruleChanceBp: 5000 }).result === 'WIN') wins++;
    expect(wins).toBeGreaterThan(1700); // ~9.5 standard deviations either side
    expect(wins).toBeLessThan(2300);
  });
});

describe('stock', () => {
  it('counts active gifts only', () => {
    expect(tierStock([gift('a', 5, 2), gift('b', 3), gift('c', 9, 1, true)])).toEqual({ stock: 8, reserved: 2, free: 6 });
  });

  it('choosing: the last unit is allowed when free equals unchosen; a used-up or retired gift is not', () => {
    const prizes = [gift('a', 1), gift('b', 2, 2), gift('c', 5, 0, true)];
    expect(checkChooseUnit({ prizes, prizeId: 'a', currentPrizeId: null, unchosen: 1 })).toMatchObject({ ok: true, changes: [{ prizeId: 'a', delta: 1 }] });
    for (const prizeId of ['b', 'c', 'nope']) expect(checkChooseUnit({ prizes, prizeId, currentPrizeId: null, unchosen: 1 }).ok).toBe(false);
  });

  it('changing: swaps one unit; same gift changes nothing; leaving a retired gift may not take a held unit', () => {
    const prizes = [gift('a', 2, 1), gift('b', 1), gift('old', 1, 1, true)];
    const swap = checkChooseUnit({ prizes, prizeId: 'b', currentPrizeId: 'a', unchosen: 2 });
    expect(swap.ok && tierStock(applyChanges(prizes, swap.changes))).toEqual({ stock: 3, reserved: 1, free: 2 });
    expect(checkChooseUnit({ prizes, prizeId: 'a', currentPrizeId: 'a', unchosen: 9 })).toMatchObject({ ok: true, changes: [] });
    expect(checkChooseUnit({ prizes, prizeId: 'b', currentPrizeId: 'old', unchosen: 2 }).ok).toBe(false);
    expect(checkChooseUnit({ prizes, prizeId: 'b', currentPrizeId: 'old', unchosen: 1 }).ok).toBe(true);
  });

  it('a replacement never takes a unit held for an unchosen winner', () => {
    const prizes = [gift('a', 3, 1)];
    expect(checkReplacementUnit({ prizes, prizeId: 'a', unchosen: 1 })).toMatchObject({ ok: true, changes: [{ prizeId: 'a', delta: 1 }] });
    expect(checkReplacementUnit({ prizes, prizeId: 'a', unchosen: 2 }).ok).toBe(false);
    expect(checkReplacementUnit({ prizes: [gift('a', 1, 1), gift('b', 5)], prizeId: 'a', unchosen: 0 }).ok).toBe(false);
    // A retired gift can still replace its own lost parcel, and takes nothing from the others.
    const retired = { ...gift('r', 2, 1), retiredAt: new Date() };
    expect(checkReplacementUnit({ prizes: [retired, gift('b', 1)], prizeId: 'r', unchosen: 1 })).toMatchObject({ ok: true, changes: [{ prizeId: 'r', delta: 1 }] });
    expect(checkReplacementUnit({ prizes: [{ ...retired, reserved: 2 }], prizeId: 'r', unchosen: 0 }).ok).toBe(false);
  });
});

describe('edits', () => {
  const cap = { campaign: live, now: NOW, currentCap: 3, newCap: 3, winners: 2, otherCaps: 2, prizes: [gift('a', 5)] };

  it('cap: not below winners; raising must fit the stock, but only once switched on', () => {
    expect(checkCapEdit({ ...cap, newCap: 2 }).ok).toBe(true);
    expect(checkCapEdit({ ...cap, newCap: 1 }).ok).toBe(false);
    expect(checkCapEdit({ ...cap, newCap: 4 }).ok).toBe(false);
    expect(checkCapEdit({ ...cap, newCap: 4, prizes: [gift('a', 6)] }).ok).toBe(true);
    expect(checkCapEdit({ ...cap, newCap: 4, campaign: paused }).ok).toBe(false);
    expect(checkCapEdit({ ...cap, newCap: 4, campaign: draft }).ok).toBe(true);
    expect(checkCapEdit({ ...cap, currentCap: null, winners: 0, newCap: 4 }).ok).toBe(false);
    expect(checkCapEdit({ ...cap, newCap: 2, otherCaps: 90 }).ok).toBe(true); // lowering is never blocked by stock
    for (const newCap of [-1, 1.5, NaN]) expect(checkCapEdit({ ...cap, newCap, winners: 0 }).ok).toBe(false);
  });

  it('stock: free may equal unchosen, never less; raising is always fine', () => {
    const s = { campaign: live, now: NOW, prizes: [gift('a', 5, 1)], prizeId: 'a', newStock: 3, tierCaps: 3, unchosen: 2 };
    expect(checkStockEdit(s).ok).toBe(true);
    expect(checkStockEdit({ ...s, unchosen: 3 }).ok).toBe(false);
    expect(checkStockEdit({ ...s, tierCaps: 4 }).ok).toBe(false);
    expect(checkStockEdit({ ...s, newStock: 6, tierCaps: 99, unchosen: 99 }).ok).toBe(true);
    expect(checkStockEdit({ ...s, newStock: 0, tierCaps: 0, unchosen: 0 }).ok).toBe(false);
    expect(checkStockEdit({ ...s, campaign: draft, tierCaps: 99, unchosen: 0 }).ok).toBe(true);
    expect(checkStockEdit({ ...s, campaign: closed, tierCaps: 99, unchosen: 0 }).ok).toBe(true);
  });

  it('retiring a gift lists every problem at once', () => {
    const r = { campaign: live, now: NOW, prizes: [gift('a', 5), gift('b', 1)], prizeId: 'a', tierCaps: 3, unchosen: 2 };
    const refused = checkRetireGift(r);
    expect(refused).toMatchObject({ ok: false, reasons: [expect.stringContaining('2 winner(s)'), expect.stringContaining('winner limits')] });
    expect(checkRetireGift({ ...r, tierCaps: 1, unchosen: 1 }).ok).toBe(true);
    expect(checkRetireGift({ ...r, prizes: [gift('a', 5, 0, true)] }).ok).toBe(false);
  });

  it('dates: a new end must be in the future; shortening is flagged; nothing changes after the stop', () => {
    const d = { campaign: live, newStartAt: START, newEndAt: END, now: NOW };
    expect(checkDatesEdit(d)).toMatchObject({ ok: true, shortens: false });
    expect(checkDatesEdit({ ...d, newEndAt: at(1) })).toMatchObject({ ok: true, shortens: true });
    expect(checkDatesEdit({ ...d, newEndAt: at(2 * HOUR) })).toMatchObject({ ok: true, shortens: false });
    expect(checkDatesEdit({ ...d, newEndAt: NOW }).ok).toBe(false);
    expect(checkDatesEdit({ ...d, newStartAt: at(1000) }).ok).toBe(false); // already started
    expect(checkDatesEdit({ ...d, newEndAt: null }).ok).toBe(false);
    expect(checkDatesEdit({ ...d, campaign: closed, newEndAt: at(9 * HOUR) }).ok).toBe(false);
    expect(checkDatesEdit({ ...d, campaign: ended, newEndAt: at(9 * HOUR) }).ok).toBe(false);
    expect(checkDatesEdit({ ...d, campaign: draft, newStartAt: at(5), newEndAt: at(5) }).ok).toBe(false);
    // A draft whose end has passed can get new dates, but only future ones; once closed it cannot.
    const expired = { ...d, campaign: { ...draft, endAt: NOW } };
    expect(checkDatesEdit({ ...expired, newEndAt: at(1) })).toMatchObject({ ok: true, shortens: false });
    expect(checkDatesEdit({ ...expired, newEndAt: at(-1) }).ok).toBe(false);
    expect(checkDatesEdit({ ...expired, campaign: { ...expired.campaign, closedAt: NOW }, newEndAt: at(1) }).ok).toBe(false);
  });

  it('spins, tier and zone, chance', () => {
    const s = { campaign: live, now: NOW, mode: 'ADD' as const, n: 2, spinsTotal: 3, spinsUsed: 3, hasWon: false };
    expect(checkSpinsEdit(s)).toMatchObject({ ok: true, spinsTotal: 5 });
    expect(checkSpinsEdit({ ...s, hasWon: true }).ok).toBe(false);
    expect(checkSpinsEdit({ ...s, mode: 'SET', n: 4, hasWon: true }).ok).toBe(false);
    expect(checkSpinsEdit({ ...s, mode: 'SET', n: 3, hasWon: true }).ok).toBe(true);
    expect(checkSpinsEdit({ ...s, mode: 'SET', n: 2 }).ok).toBe(false);
    expect(checkSpinsEdit({ ...s, n: -1 }).ok).toBe(false);
    expect(checkSpinsEdit({ ...s, campaign: ended }).ok).toBe(false);
    expect(checkSpinsEdit({ ...s, campaign: { ...draft, endAt: NOW } }).ok).toBe(true);

    const [a, b] = [{ tierId: 't', zoneKey: 'N' }, { tierId: 't', zoneKey: 'S' }];
    expect(checkTierZoneEdit({ spinsUsed: 0, current: a, next: b }).ok).toBe(true);
    expect(checkTierZoneEdit({ spinsUsed: 1, current: a, next: b }).ok).toBe(false);
    expect(checkTierZoneEdit({ spinsUsed: 1, current: a, next: { ...a } }).ok).toBe(true);

    expect(checkChance(0)).toEqual({ ok: true, warnings: [] });
    expect(checkChance(10_000)).toMatchObject({ ok: true, warnings: [expect.any(String)] });
    expect(checkChance(10_001).ok).toBe(false);
  });
});

describe('claim steps', () => {
  const full: SpinClaimDetails = { claimantName: 'Asha', address: '1 Main Rd', panNumber: 'ABCDE1234F', panImageKey: 'spin/x.jpg' };
  const ctx = (claimStatus: SpinClaimStatus, over: { fulfilmentStatus?: SpinFulfilmentStatus; campaign?: SpinCampaignTimes; now?: Date } = {}) => ({
    claimStatus,
    fulfilmentStatus: over.fulfilmentStatus ?? ('NOT_SENT' as const),
    campaign: over.campaign ?? live,
    now: over.now ?? NOW,
  });

  it('choosing: only with no spins left, until the first submission, and only while live', () => {
    const choose = { action: 'OUTLET_CHOOSE' as const, wheelOn: true, spinsRemaining: 0 };
    expect(checkClaimStep({ ...ctx('WON'), ...choose })).toMatchObject({ ok: true, next: 'CHOSEN', releasesUnit: false });
    expect(checkClaimStep({ ...ctx('CHOSEN'), ...choose }).ok).toBe(true);
    expect(checkClaimStep({ ...ctx('WON'), ...choose, spinsRemaining: 1 }).ok).toBe(false);
    for (const s of ['SUBMITTED', 'SENT_BACK', 'CHECKED', 'CANCELLED', 'FORFEITED'] as const) expect(checkClaimStep({ ...ctx(s), ...choose }).ok).toBe(false);
    expect(checkClaimStep({ ...ctx('WON', { now: new Date(END.getTime() - 1) }), ...choose }).ok).toBe(true);
    expect(checkClaimStep({ ...ctx('WON', { now: END }), ...choose }).ok).toBe(false);
    expect(checkClaimStep({ ...ctx('WON', { campaign: paused }), ...choose }).ok).toBe(false);
    expect(checkClaimStep({ ...ctx('WON'), ...choose, wheelOn: false }).ok).toBe(false);
  });

  it('submitting: from CHOSEN or SENT_BACK, complete, while live', () => {
    const submit = { action: 'OUTLET_SUBMIT' as const, wheelOn: true, details: full };
    expect(checkClaimStep({ ...ctx('CHOSEN'), ...submit })).toMatchObject({ ok: true, next: 'SUBMITTED' });
    expect(checkClaimStep({ ...ctx('SENT_BACK'), ...submit })).toMatchObject({ ok: true, next: 'SUBMITTED' });
    for (const s of ['WON', 'SUBMITTED', 'CHECKED'] as const) expect(checkClaimStep({ ...ctx(s), ...submit }).ok).toBe(false);
    expect(reasonsOf(checkClaimStep({ ...ctx('CHOSEN'), ...submit, details: { ...full, panImageKey: null, address: ' ' } }))).toBe('Still needed: address, PAN card photo.');
    expect(checkClaimStep({ ...ctx('SENT_BACK', { campaign: closed }), ...submit }).ok).toBe(false);
  });

  it('Gifsy edits work before and after the stop, but never on a forfeited or cancelled win', () => {
    const edit = { action: 'GIFSY_EDIT' as const, details: full, changed: ['address' as const], reason: 'Outlet called' };
    for (const campaign of [live, paused, closed, ended]) {
      expect(checkClaimStep({ ...ctx('CHOSEN', { campaign }), ...edit })).toMatchObject({ ok: true, next: 'SUBMITTED' });
      expect(checkClaimStep({ ...ctx('SENT_BACK', { campaign }), ...edit })).toMatchObject({ ok: true, next: 'SUBMITTED' });
      expect(checkClaimStep({ ...ctx('CHECKED', { campaign }), ...edit })).toMatchObject({ ok: true, next: 'CHECKED' });
    }
    expect(checkClaimStep({ ...ctx('CHOSEN'), ...edit, details: { ...full, panNumber: null } })).toMatchObject({ ok: true, next: 'CHOSEN' });
    expect(checkClaimStep({ ...ctx('SUBMITTED'), ...edit, details: { ...full, address: '' } }).ok).toBe(false);
    for (const field of ['name', 'panNumber', 'panImage', 'otherImage'] as const) {
      expect(checkClaimStep({ ...ctx('CHECKED'), ...edit, changed: [field] })).toMatchObject({ ok: true, next: 'SUBMITTED' });
    }
    expect(checkClaimStep({ ...ctx('CHECKED', { fulfilmentStatus: 'DISPATCHED' }), ...edit })).toMatchObject({ ok: true, warnings: [expect.any(String)] });
    for (const s of ['WON', 'FORFEITED', 'CANCELLED'] as const) expect(checkClaimStep({ ...ctx(s), ...edit }).ok).toBe(false);
    expect(reasonsOf(checkClaimStep({ ...ctx('WON', { campaign: closed }), ...edit }))).toContain('forfeited');
    expect(checkClaimStep({ ...ctx('CHOSEN'), ...edit, reason: '  ' }).ok).toBe(false);
    expect(checkClaimStep({ ...ctx('CHOSEN'), ...edit, changed: [] }).ok).toBe(false);
  });

  it('an edit without a change: only complete details of a sent-back claim can be confirmed, with a reason', () => {
    const confirm = { action: 'GIFSY_EDIT' as const, details: full, changed: [], reason: 'The photo was fine' };
    for (const campaign of [live, paused, closed, ended]) expect(checkClaimStep({ ...ctx('SENT_BACK', { campaign }), ...confirm })).toMatchObject({ ok: true, next: 'SUBMITTED' });
    expect(checkClaimStep({ ...ctx('SENT_BACK'), ...confirm, reason: ' ' }).ok).toBe(false);
    expect(reasonsOf(checkClaimStep({ ...ctx('SENT_BACK'), ...confirm, details: { ...full, address: '' } }))).toBe('Nothing was changed.');
    for (const s of ['WON', 'CHOSEN', 'SUBMITTED', 'CHECKED', 'FORFEITED', 'CANCELLED'] as const) expect(checkClaimStep({ ...ctx(s), ...confirm }).ok).toBe(false);
  });

  it('check and send back', () => {
    expect(checkClaimStep({ ...ctx('SUBMITTED', { campaign: closed }), action: 'GIFSY_CHECK', details: full })).toMatchObject({ ok: true, next: 'CHECKED' });
    expect(checkClaimStep({ ...ctx('CHOSEN'), action: 'GIFSY_CHECK', details: full }).ok).toBe(false);
    const back = { action: 'GIFSY_SEND_BACK' as const, reason: 'PAN photo unclear' };
    expect(checkClaimStep({ ...ctx('SUBMITTED'), ...back })).toMatchObject({ ok: true, next: 'SENT_BACK' });
    expect(checkClaimStep({ ...ctx('SUBMITTED', { now: END }), ...back }).ok).toBe(false);
    expect(checkClaimStep({ ...ctx('SUBMITTED', { fulfilmentStatus: 'DISPATCHED' }), ...back }).ok).toBe(false);
  });

  it('cancel: before sending, or after the failed parcel came back; it releases the unit', () => {
    const cancel = { action: 'GIFSY_CANCEL' as const, reason: 'No details received', failedParcel: null };
    for (const s of ['CHOSEN', 'SENT_BACK', 'SUBMITTED', 'CHECKED'] as const) {
      expect(checkClaimStep({ ...ctx(s, { campaign: closed }), ...cancel })).toMatchObject({ ok: true, next: 'CANCELLED', releasesUnit: true });
    }
    expect(checkClaimStep({ ...ctx('WON'), ...cancel }).ok).toBe(false);
    expect(checkClaimStep({ ...ctx('CANCELLED'), ...cancel }).ok).toBe(false);
    const failed = ctx('CHECKED', { fulfilmentStatus: 'FAILED' });
    expect(checkClaimStep({ ...failed, ...cancel, failedParcel: 'RETURNED' }).ok).toBe(true);
    expect(checkClaimStep({ ...failed, ...cancel, failedParcel: 'LOST' }).ok).toBe(false);
    expect(checkClaimStep({ ...failed, ...cancel }).ok).toBe(false);
    for (const fulfilmentStatus of ['DISPATCHED', 'DELIVERED'] as const) {
      expect(checkClaimStep({ ...ctx('CHECKED', { fulfilmentStatus }), ...cancel }).ok).toBe(false);
    }
  });

  it('missing details and the re-check mark', () => {
    expect(missingClaimDetails(full)).toEqual([]);
    expect(missingClaimDetails({ claimantName: null, address: null, panNumber: null, panImageKey: null })).toHaveLength(4);
    expect(recheckNeeded({ claimStatus: 'SUBMITTED', fulfilmentStatus: 'DELIVERED' })).toBe(true);
    expect(recheckNeeded({ claimStatus: 'SUBMITTED', fulfilmentStatus: 'NOT_SENT' })).toBe(false);
  });
});

describe('delivery steps', () => {
  const f = { claimStatus: 'CHECKED' as SpinClaimStatus, fulfilmentStatus: 'NOT_SENT' as SpinFulfilmentStatus, failedParcel: null, taxRecorded: true };

  it('sending needs a checked claim and the tax decision', () => {
    expect(checkFulfilmentStep({ ...f, action: 'DISPATCH' })).toMatchObject({ ok: true, next: 'DISPATCHED', needsNewUnit: false });
    const bad = checkFulfilmentStep({ ...f, action: 'DISPATCH', claimStatus: 'SUBMITTED', taxRecorded: false });
    expect(!bad.ok && (bad as { reasons: string[] }).reasons).toHaveLength(2);
    expect(checkFulfilmentStep({ ...f, action: 'DISPATCH', fulfilmentStatus: 'FAILED' }).ok).toBe(false);
  });

  it('re-sending: the parcel must have come back or be lost; only a loss takes a new unit', () => {
    const failed = { ...f, action: 'RESEND' as const, fulfilmentStatus: 'FAILED' as const };
    expect(checkFulfilmentStep(failed).ok).toBe(false);
    expect(checkFulfilmentStep({ ...failed, failedParcel: 'RETURNED' })).toMatchObject({ ok: true, needsNewUnit: false });
    expect(checkFulfilmentStep({ ...failed, failedParcel: 'LOST' })).toMatchObject({ ok: true, needsNewUnit: true });
    expect(checkFulfilmentStep({ ...failed, failedParcel: 'LOST', claimStatus: 'SUBMITTED' }).ok).toBe(false);
  });

  it('outcomes', () => {
    const sent = { ...f, fulfilmentStatus: 'DISPATCHED' as const };
    expect(checkFulfilmentStep({ ...sent, action: 'MARK_DELIVERED' })).toMatchObject({ next: 'DELIVERED' });
    expect(checkFulfilmentStep({ ...sent, action: 'MARK_FAILED', claimStatus: 'SUBMITTED' })).toMatchObject({ next: 'FAILED' });
    expect(checkFulfilmentStep({ ...f, action: 'MARK_DELIVERED' }).ok).toBe(false);
    const failed = { ...f, fulfilmentStatus: 'FAILED' as const };
    expect(checkFulfilmentStep({ ...failed, action: 'MARK_LOST' })).toMatchObject({ next: 'FAILED', marksUnitLost: true });
    expect(checkFulfilmentStep({ ...failed, action: 'MARK_RETURNED' })).toMatchObject({ next: 'FAILED', marksUnitLost: false });
    expect(checkFulfilmentStep({ ...failed, action: 'MARK_LOST', failedParcel: 'LOST' }).ok).toBe(false);
  });
});

describe('switch-on checks', () => {
  const ready: SwitchOnInput = {
    campaign: { ...draft, terms: 'T&C', templates: { otp: 'otp1', claimSubmitted: 'cs1' } },
    tiers: [{ id: 't', name: 'Gold' }],
    prizes: [{ ...gift('a', 3), tierId: 't' }],
    rules: [{ tierId: 't', zoneKey: 'N', cap: 3 }],
    listPairs: [{ tierId: 't', zoneKey: 'N', zoneName: 'North' }],
    trustedVisitorIp: true,
    now: NOW,
  };

  it('ready when everything is in place, caps equal to stock included', () => {
    expect(switchOnGaps(ready)).toEqual([]);
  });

  it('returns every gap at once', () => {
    const gaps = switchOnGaps({
      ...ready,
      campaign: { status: 'DRAFT', startAt: null, endAt: null, closedAt: null, terms: ' ', templates: {} },
      tiers: [...ready.tiers, { id: 'u', name: 'Silver' }],
      rules: [{ tierId: 't', zoneKey: 'N', cap: 4 }],
      listPairs: [...ready.listPairs, { tierId: 'u', zoneKey: 'S', zoneName: 'South' }],
      trustedVisitorIp: false,
    });
    for (const text of ['start date', 'end date', 'terms', '"OTP"', '"claim submitted"', 'Tier "Gold": the winner limits', 'Tier "Silver" has no gift', 'tier "Silver", zone "South"', 'IP address']) {
      expect(gaps.filter((g) => g.includes(text))).toHaveLength(1);
    }
    expect(gaps).toHaveLength(9);
  });

  it('a passed end, a retired-only tier, an empty list, and a resume that would break the guarantee', () => {
    expect(switchOnGaps({ ...ready, campaign: { ...ready.campaign, endAt: NOW } })).toEqual(['The end date has passed.']);
    expect(switchOnGaps({ ...ready, prizes: [{ ...gift('a', 3, 0, true), tierId: 't' }], rules: [{ tierId: 't', zoneKey: 'N', cap: 0 }] })).toEqual(['Tier "Gold" has no gift in stock.']);
    expect(switchOnGaps({ ...ready, listPairs: [] })).toEqual(['The outlet list is empty.']);
    expect(switchOnGaps({ ...ready, unchosenByTier: new Map([['t', 3]]) })).toEqual([]);
    expect(switchOnGaps({ ...ready, unchosenByTier: new Map([['t', 4]]) })).toHaveLength(1);
  });

  it('a tier nobody uses needs no stock: only listed outlets or a cap above 0 ask for it', () => {
    const tiers = [...ready.tiers, { id: 'u', name: 'Spare' }];
    expect(switchOnGaps({ ...ready, tiers })).toEqual([]);
    expect(switchOnGaps({ ...ready, tiers, rules: [...ready.rules, { tierId: 'u', zoneKey: 'N', cap: 0 }] })).toEqual([]);
    const capped = switchOnGaps({ ...ready, tiers, rules: [...ready.rules, { tierId: 'u', zoneKey: 'N', cap: 1 }] });
    expect(capped).toContain('Tier "Spare" has no gift in stock.');
    // Winners still waiting are never forgotten, whatever the list says.
    expect(switchOnGaps({ ...ready, tiers, unchosenByTier: new Map([['u', 1]]) })).toHaveLength(1);
  });

  it('a tier without stock can never give a win, at any chance and cap', () => {
    const { free } = tierStock([]);
    expect(decideSpin({ alreadyWon: false, ownChanceBp: 10_000, ruleChanceBp: 10_000, cap: 99, winners: 0, free, unchosen: 0 })).toMatchObject({ result: 'LOSE', lossReason: 'NO_STOCK' });
  });
});
