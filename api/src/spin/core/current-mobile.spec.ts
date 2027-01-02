import { currentMobileOf, entryMobile, outletMobile, type SpinEntryPhones, type SpinOutletPhones } from './current-mobile';

type Partner = NonNullable<SpinOutletPhones['partner']>;
const user: NonNullable<Partner['user']> = { clientId: 'a', phone: '9000000001', status: 'ACTIVE', deletedAt: null };
const partner: Partner = { clientId: 'a', phone: '9000000002', deletedAt: null, user };
const outlet: SpinOutletPhones = { clientId: 'a', phone: '9000000003', deletedAt: null, partner };
const entry: SpinEntryPhones = { clientId: 'a', mobile: '9000000004', outletId: 'o', outlet };
const gone = new Date();

const own = (o: Partial<SpinOutletPhones>) => outletMobile({ ...outlet, ...o }, 'a');
const withPartner = (p: Partial<Partner>) => own({ partner: { ...partner, ...p } });
const withUser = (u: Partial<typeof user>) => withPartner({ user: { ...user, ...u } });
const held = (mobile: string) => ({ state: 'HELD', mobile });

describe('current mobile (§4.3)', () => {
  it('login, then partner, then outlet, then none held', () => {
    expect(own({})).toEqual(held('9000000001'));
    expect(withUser({ status: 'PENDING_VERIFICATION' })).toEqual(held('9000000001'));
    expect(withPartner({ user: null })).toEqual(held('9000000002'));
    expect(withPartner({ user: null, phone: ' ' })).toEqual(held('9000000003'));
    expect(own({ partner: null })).toEqual(held('9000000003'));
    expect(own({ partner: null, phone: null })).toEqual({ state: 'NONE' });
    expect(own({ partner: null, phone: ' ' })).toEqual({ state: 'NONE' });
  });

  it('formats do not matter', () => {
    for (const phone of ['+91 90000 00001', '919000000001', '90000-00001']) expect(withUser({ phone })).toEqual(held('9000000001'));
  });

  const BLOCKED: Array<[string, ReturnType<typeof own>, RegExp]> = [
    ['login switched off', withUser({ status: 'INACTIVE' }), /login .* is switched off/],
    ['login suspended', withUser({ status: 'SUSPENDED' }), /login .* is switched off/],
    ['login removed', withUser({ deletedAt: gone }), /login .* removed/],
    ['login of another client', withUser({ clientId: 'b' }), /login .* removed/],
    ['login number not valid', withUser({ phone: '123' }), /login is not a valid mobile/],
    ['partner removed', withPartner({ deletedAt: gone }), /partner .* removed/],
    ['partner of another client', withPartner({ clientId: 'b' }), /partner .* removed/],
    ['partner number not valid', withPartner({ user: null, phone: '123' }), /partner's mobile .* not a valid/],
    ['outlet number not valid', own({ partner: null, phone: '123' }), /outlet's mobile .* not a valid/],
    ['outlet removed', own({ deletedAt: gone }), /outlet has been removed/],
    ['outlet of another client', own({ clientId: 'b' }), /outlet has been removed/],
    ['outlet not found', outletMobile(null, 'a'), /outlet has been removed/],
  ];
  it.each(BLOCKED)('blocked, never an older number: %s', (_n, r, reason) => {
    expect(r).toEqual({ state: 'BLOCKED', reason: expect.stringMatching(reason) });
    // Shown to staff in lists: no number in it.
    expect(JSON.stringify(r)).not.toMatch(/\d{3}/);
  });

  it('an entry uses its uploaded mobile only when it is not linked or no number is held', () => {
    expect(entryMobile(entry)).toEqual(held('9000000001'));
    const uploaded = { state: 'UPLOADED', mobile: '9000000004' };
    expect(entryMobile({ ...entry, outletId: null, outlet: null })).toEqual(uploaded);
    expect(entryMobile({ ...entry, outlet: { ...outlet, partner: null, phone: null } })).toEqual(uploaded);
    expect(entryMobile({ ...entry, outletId: null, outlet: null, mobile: '12' }).state).toBe('BLOCKED');
    const linkedToRemoved = { ...entry, outlet: null };
    expect(entryMobile(linkedToRemoved).state).toBe('BLOCKED');
    expect([currentMobileOf(entry), currentMobileOf(linkedToRemoved)]).toEqual(['9000000001', null]);
  });
});
