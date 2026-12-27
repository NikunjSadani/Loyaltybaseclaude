import { runFacts, type FactPair, type FactsInput } from './run-facts';
import { spinPublicUrl } from './spin-public-url';

const pair = (over: Partial<FactPair> = {}): FactPair => ({ tierId: 't', zoneKey: 'NORTH', outlets: 10, spinsTotal: 20, open: 10, openOwn: 0, openByRule: 10, ableOwn: 0, ableByRule: 10, ...over });
const rule = (over: object = {}) => ({ tierId: 't', zoneKey: 'NORTH', zoneName: 'North', winChanceBp: 500, cap: 4, winners: 0, ...over });
const gift = (stock: number, over: object = {}) => ({ id: 'p', tierId: 't', stock, reserved: 0, retiredAt: null, ...over });
const facts = (over: Partial<FactsInput> = {}) =>
  runFacts({ stopped: false, tiers: [{ id: 't', name: 'Gold' }], rules: [rule()], prizes: [gift(100)], pairs: [pair()], unchosenByTier: new Map(), chosenNotSubmitted: 0, ...over });

describe('runFacts', () => {
  it('maxWinners is the smallest of cap left, gifts left and outlets that can still win', () => {
    expect(facts()).toEqual({ outlets: 10, spinsTotal: 20, maxWinners: 4, freeGifts: 100, unwinnable: [], chosenNotSubmitted: 0 });
    expect(facts({ rules: [rule({ winners: 3 })] }).maxWinners).toBe(1);
    expect(facts({ pairs: [pair({ ableByRule: 2 })] }).maxWinners).toBe(2);
    // One of the 3 free gifts waits for a winner who has not chosen.
    expect(facts({ prizes: [gift(5, { reserved: 2 })], unchosenByTier: new Map([['t', 1]]) })).toMatchObject({ freeGifts: 3, maxWinners: 2 });
    // A retired gift counts for nothing, and tiers do not share gifts.
    expect(facts({ prizes: [gift(5, { retiredAt: new Date() }), gift(1), gift(50, { tierId: 'other' })] }).maxWinners).toBe(1);
    // The gifts of a tier are shared by its zones.
    expect(facts({ rules: [rule(), rule({ zoneKey: 'SOUTH', zoneName: 'South' })], pairs: [pair(), pair({ zoneKey: 'SOUTH' })], prizes: [gift(6)] }).maxWinners).toBe(6);
    expect(facts({ stopped: true })).toMatchObject({ maxWinners: 0, unwinnable: [] });
  });
  it("counts an outlet's own chance, both ways", () => {
    const zero = [rule({ winChanceBp: 0 })];
    expect(facts({ rules: zero })).toMatchObject({ maxWinners: 0, unwinnable: [{ tierName: 'Gold', zoneName: 'North', outlets: 10, why: 'CHANCE_ZERO' }] });
    // Three have their own chance: they can win and are not part of the group.
    expect(facts({ rules: zero, pairs: [pair({ openOwn: 3, ableOwn: 3, openByRule: 7, ableByRule: 7 })] })).toMatchObject({ maxWinners: 3, unwinnable: [{ outlets: 7, why: 'CHANCE_ZERO' }] });
    expect(facts({ rules: zero, pairs: [pair({ openOwn: 10, ableOwn: 10, openByRule: 0, ableByRule: 0 })] })).toMatchObject({ maxWinners: 4, unwinnable: [] });
    // The rule gives a chance, but every outlet has its own 0.
    expect(facts({ pairs: [pair({ openByRule: 0, ableByRule: 0 })] })).toMatchObject({ maxWinners: 0, unwinnable: [{ outlets: 10, why: 'CHANCE_ZERO' }] });
    // Some outlets with an own 0 were set that way: others in the group can win.
    expect(facts({ pairs: [pair({ openByRule: 6, ableByRule: 6 })] })).toMatchObject({ maxWinners: 4, unwinnable: [] });
  });
  it('names a cap of 0 and a tier without gifts, once per group, and stays silent when a zone simply reached its cap', () => {
    expect(facts({ rules: [rule({ cap: 0, winChanceBp: 0 })] })).toMatchObject({ maxWinners: 0, unwinnable: [{ outlets: 10, why: 'CAP_ZERO' }] });
    expect(facts({ prizes: [] })).toMatchObject({ freeGifts: 0, maxWinners: 0, unwinnable: [{ outlets: 10, why: 'NO_GIFT' }] });
    expect(facts({ prizes: [gift(2)], unchosenByTier: new Map([['t', 2]]) }).unwinnable).toMatchObject([{ why: 'NO_GIFT' }]);
    expect(facts({ rules: [rule({ winners: 4 })], prizes: [] })).toMatchObject({ maxWinners: 0, unwinnable: [] });
    expect(facts({ pairs: [], prizes: [] })).toMatchObject({ outlets: 0, maxWinners: 0, unwinnable: [] });
  });
});

describe('spinPublicUrl', () => {
  const one = [{ domain: 'brand.gifsy.in', isPrimary: true }];
  const prod = { TENANT_LINK_ENV: 'production' };
  it('is the full link on the one registered address, with the staging form on staging', () => {
    expect(spinPublicUrl(one, 'a', 'diwali-1', prod)).toBe('https://brand.gifsy.in/spin/diwali-1');
    expect(spinPublicUrl(one, 'a', 'diwali-1', { TENANT_LINK_ENV: 'staging' })).toBe('https://uat-brand.gifsy.in/spin/diwali-1');
  });
  it('with several addresses it is the primary one, whichever that is and in any order', () => {
    const rows = (primary: string) => ['a.gifsy.in', 'brand.gifsy.in'].map((domain) => ({ domain, isPrimary: domain === primary }));
    for (const host of ['a.gifsy.in', 'brand.gifsy.in']) {
      expect(spinPublicUrl(rows(host), 'a', 'x', prod)).toBe('https://' + host + '/spin/x');
      expect(spinPublicUrl(rows(host).reverse(), 'a', 'x', prod)).toBe('https://' + host + '/spin/x');
      expect(spinPublicUrl(rows(host), 'a', 'x', { TENANT_LINK_ENV: 'staging' })).toBe('https://uat-' + host + '/spin/x');
    }
  });
  it('a primary address of the other environment gives the same link as tickets: the gifsy.in address of the client', () => {
    expect(spinPublicUrl([{ domain: 'uat-brand.gifsy.in', isPrimary: true }], 'a', 'x', prod)).toBe('https://a.gifsy.in/spin/x');
    expect(spinPublicUrl([{ domain: 'brand.example', isPrimary: true }], 'a', 'x', { TENANT_LINK_ENV: 'staging' })).toBe('https://uat-a.gifsy.in/spin/x');
  });
  it('is null without a primary address, and on a local machine', () => {
    expect(spinPublicUrl([], 'a', 'x', prod)).toBeNull();
    expect(spinPublicUrl([{ domain: 'brand.gifsy.in', isPrimary: false }], 'a', 'x', prod)).toBeNull();
    expect(spinPublicUrl(one, 'a', 'x', { TENANT_LINK_ENV: 'local' })).toBeNull();
  });
});
