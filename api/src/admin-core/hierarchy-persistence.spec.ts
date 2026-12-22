/**
 * Unit tests for the phone ↔ employeeCode uniqueness guard added to persistHierarchy.
 *
 * A phone is a person's login: it must map to exactly one employee per tenant. Before
 * this guard, a phone already attached to a different SalesUser (or reused twice within
 * one file) blew up as a raw P2002 on SalesUser.userId — a 500 that also rolled back the
 * snapshot ("0 after refresh"). These tests pin the guard's clean 400 behaviour and the
 * blank-phone resolution (blank ≠ a shared empty-string user).
 */
import { BadRequestException } from '@nestjs/common';
import {
  persistHierarchy,
  DEOLEO_HIERARCHY,
  BAJAJ_HIERARCHY,
  buildLevelRows,
  hierarchyConfigForTenant,
  mapRoleCodeToUserRole,
  syntheticPlaceholderPhone,
  hierarchyVacantWarning,
  isVacantLogin,
  vacantRowReason,
  type HierarchyEmployee,
} from './hierarchy-persistence';
import { displayablePhone, isVacantDisplayName } from './hierarchy-persistence';

describe('isVacantDisplayName (display-only vacancy by name, 2026-12-21)', () => {
  it.each(['Vacant', 'VACANT', '  vacant ', '(vacant) SO002', '(Vacant)', 'Vacant - North', 'Vacant-North', 'Vacant (ASM)', 'vacant: ZN1',
    'VACANT_ASM', 'Vacant1', 'VACANT 2', 'Vacancy', 'VACANCY - SO', 'Position Vacant', 'POSITION_VACANT', 'Post Vacant'])(
    '%p → vacant', (n) => expect(isVacantDisplayName(n)).toBe(true));
  it.each(['Vacanti Rao', 'Vacantha Kumar', 'Ravi Vacant', 'Positionvacant', 'Sukanta Das', '', null, undefined])(
    '%p → not vacant', (n) => expect(isVacantDisplayName(n as string | null | undefined)).toBe(false));
});

type ExistingUser = { phone: string; salesUser: { employeeCode: string } | null };

/**
 * Minimal Prisma.TransactionClient mock that records the phones of newly-created users.
 *
 * `existingSalesUsersByCode` maps an employeeCode → its existing SalesUser row (the userId the
 * persist loop resolves via salesUser.findUnique). Codes absent from the map are treated as
 * brand-new employees (findUnique → null → resolve-ACTIVE-holder (none) → user.create runs).
 */
function makeTx(
  existingUsers: ExistingUser[] = [],
  existingSalesUsersByCode: Record<string, { userId: string; user?: { phone: string; status: string } }> = {},
  /** ZTMSE: the tenant's side levels (none = Deoleo / Bajaj) and the salesUser.findMany answers, in call order. */
  zonal: { sideLevels?: Array<{ id: string; code: string; name: string }>; salesUserFindMany?: unknown[][] } = {},
) {
  const suFindMany = [...(zonal.salesUserFindMany ?? [])];
  const upsertedUserPhones: string[] = [];
  let userSeq = 0;
  let salesSeq = 0;
  const tx = {
    user: {
      findMany: jest.fn().mockResolvedValue(existingUsers),
      findUnique: jest.fn().mockResolvedValue(null),
      // Brand-new employee → resolve ACTIVE holder (none here) then create; records created phones.
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation((args: any) => {
        upsertedUserPhones.push(args.data.phone);
        return Promise.resolve({ id: `user-${userSeq++}` });
      }),
      update: jest
        .fn()
        .mockImplementation((args: any) => Promise.resolve({ id: args.where.id })),
    },
    salesHierarchyLevel: {
      findMany: jest.fn().mockResolvedValue(zonal.sideLevels ?? []),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      upsert: jest
        .fn()
        .mockImplementation((args: any) =>
          Promise.resolve({ id: `lvl-${args.where.clientId_code.code}` }),
        ),
    },
    pushSubscription: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    salesUser: {
      findUnique: jest.fn().mockImplementation((args: any) => {
        const code = args.where.clientId_employeeCode.employeeCode;
        return Promise.resolve(existingSalesUsersByCode[code] ?? null);
      }),
      upsert: jest.fn().mockImplementation((args: any) =>
        Promise.resolve({ id: `su-${args.where.clientId_employeeCode.employeeCode}-${salesSeq++}` }),
      ),
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockImplementation(() => Promise.resolve(suFindMany.shift() ?? [])),
    },
  };
  return { tx: tx as any, upsertedUserPhones };
}

const CLIENT = 'deoleo';

function emp(over: Partial<HierarchyEmployee>): HierarchyEmployee {
  return {
    id: 'XSR-1',
    roleCode: 'XSR',
    reportsToId: null,
    name: 'Anil',
    mobile: '9900000001',
    status: 'ACTIVE',
    ...over,
  };
}

describe('persistHierarchy — phone ↔ employeeCode guard', () => {
  it('rejects two employee codes that share the same phone within one file', async () => {
    const employees = [
      emp({ id: 'XSR-1', mobile: '9900000001' }),
      emp({ id: 'XSR-2', mobile: '9900000001' }), // same phone, different code
    ];
    const { tx } = makeTx([]);
    await expect(persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/more than one employee/i);
  });

  it('rejects a phone already owned by a DIFFERENT existing employee code', async () => {
    const employees = [emp({ id: 'XSR-NEW', mobile: '9875436349' })];
    const { tx } = makeTx([{ phone: '9875436349', salesUser: { employeeCode: 'XSR-OLD' } }]);
    await expect(
      persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/already belongs to employee XSR-OLD/i);
  });

  it('rejects a phone already used by a non-sales account (no salesUser)', async () => {
    const employees = [emp({ id: 'XSR-NEW', mobile: '6289864191' })];
    const { tx } = makeTx([{ phone: '6289864191', salesUser: null }]);
    await expect(
      persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/already used by another account/i);
  });

  it("scopes the DB phone-conflict scan to ACTIVE users (a deactivated user's freed phone no longer blocks)", async () => {
    // Deactivate-frees-phone: only an ACTIVE user reserves a (clientId, phone). The freed
    // number of an INACTIVE user must no longer be returned by the conflict scan — the DB
    // (ACTIVE-only) yields no holder here, so a brand-new employee on that phone uploads clean.
    const employees = [emp({ id: 'XSR-NEW', mobile: '9875436349' })];
    const { tx } = makeTx([]); // ACTIVE-only query finds no holder
    await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(tx.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: 'ACTIVE' }),
      }),
    );
  });

  it('allows an idempotent re-upload of the SAME (code, phone)', async () => {
    const employees = [emp({ id: 'XSR-1', mobile: '9900000001' })];
    const { tx } = makeTx([{ phone: '9900000001', salesUser: { employeeCode: 'XSR-1' } }]);
    const result = await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(result.salesUsersUpserted).toBe(1);
  });

  it('rejects a blank Employee ID (would otherwise P2002 on employeeCode)', async () => {
    const employees = [emp({ id: '   ', mobile: '9900000001' })];
    const { tx } = makeTx([]);
    await expect(
      persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/non-blank Employee ID/i);
  });

  it('rejects a duplicate Employee ID within the upload', async () => {
    const employees = [
      emp({ id: 'XSR-1', mobile: '9900000001' }),
      emp({ id: 'XSR-1', mobile: '9900000002' }), // same code, different phone
    ];
    const { tx } = makeTx([]);
    await expect(
      persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/appears more than once/i);
  });

  it('updates the SAME User row in place when an existing employee’s phone is corrected (no orphan)', async () => {
    // XSR-1 already exists: SalesUser(employeeCode=XSR-1) → User(id=user-existing) at phone P1.
    // Re-upload the SAME code with a NEW phone P2. The fix must UPDATE user-existing to P2
    // (freeing P1 on the same row), NOT create a second User and orphan the old one.
    const employees = [emp({ id: 'XSR-1', mobile: '9900000002' })]; // P2
    const { tx, upsertedUserPhones } = makeTx(
      // §0b guard: P2 is not yet owned by anyone → no conflict.
      [],
      // §2: XSR-1 already has a canonical User.
      { 'XSR-1': { userId: 'user-existing' } },
    );

    await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);

    // (a) the existing User row was updated in place to the new phone P2…
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'user-existing' },
      data: expect.objectContaining({ phone: '9900000002' }),
    });
    // (b) …and NO new User was created for this existing employee (no orphan left behind).
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(upsertedUserPhones).toEqual([]);
    // the SalesUser is re-pointed at the SAME resolved user id, not a fresh one.
    expect(tx.salesUser.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ userId: 'user-existing' }),
      }),
    );
  });

  it('creates a fresh User via the phone-keyed upsert for a BRAND-NEW employee', async () => {
    // No existing SalesUser for XSR-NEW → findUnique returns null → the create branch runs.
    const employees = [emp({ id: 'XSR-NEW', mobile: '9900000009' })];
    const { tx, upsertedUserPhones } = makeTx([], {}); // no existing salesUser
    await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(upsertedUserPhones).toEqual(['9900000009']);
  });

  it('gives each blank-phone employee a UNIQUE synthetic phone (no empty-string collapse)', async () => {
    const employees = [
      emp({ id: 'XSR-A', name: 'A', mobile: '' }),
      emp({ id: 'XSR-B', name: 'B', mobile: '' }),
    ];
    const { tx, upsertedUserPhones } = makeTx([]);
    await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(upsertedUserPhones).toEqual([
      syntheticPlaceholderPhone('XSR-A'),
      syntheticPlaceholderPhone('XSR-B'),
    ]);
    // distinct → no two users collapse onto one (clientId, '') row
    expect(new Set(upsertedUserPhones).size).toBe(2);
  });

  it('K3: an EXISTING employee re-uploaded as a vacant PLACEHOLDER is returned in vacatedUserIds (sessions revoked by the caller)', async () => {
    const employees = [
      emp({ id: 'XSR-1', status: 'PLACEHOLDER' as HierarchyEmployee['status'], name: undefined, mobile: '' }),
      emp({ id: 'XSR-2', mobile: '9900000002' }), // existing, still a real person → not vacated
      emp({ id: 'XSR-NEW', status: 'PLACEHOLDER' as HierarchyEmployee['status'], name: undefined, mobile: '' }), // new vacant slot
    ];
    const { tx } = makeTx([], { 'XSR-1': { userId: 'user-1' }, 'XSR-2': { userId: 'user-2' } });
    const result = await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(result.vacatedUserIds).toEqual(['user-1']);
  });

  it('VACATE via upload: the departed person email / avatar / language / FCM token are cleared and push subscriptions deleted', async () => {
    const employees = [emp({ id: 'XSR-1', status: 'PLACEHOLDER' as HierarchyEmployee['status'], name: undefined, mobile: '' })];
    const { tx } = makeTx([], { 'XSR-1': { userId: 'user-1', user: { phone: '9900000001', status: 'ACTIVE' } } });
    await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(tx.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: expect.objectContaining({
        phone: syntheticPlaceholderPhone('XSR-1'), name: '(vacant) XSR-1', status: 'INACTIVE',
        email: null, avatarUrl: null, preferredLanguage: 'en', fcmToken: null,
      }),
    });
  });

  it('FILL via upload: a vacant position gets a BRAND-NEW login; the old row is kept as a closed "(former)" record', async () => {
    const employees = [emp({ id: 'XSR-1', name: 'New Person', mobile: '9900000077' })];
    const { tx, upsertedUserPhones } = makeTx([], {
      'XSR-1': { userId: 'user-old', user: { phone: syntheticPlaceholderPhone('XSR-1'), status: 'INACTIVE' } },
    });
    const result = await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    // New login, ACTIVE, real phone.
    expect(upsertedUserPhones).toEqual(['9900000077']);
    expect(tx.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ phone: '9900000077', name: 'New Person', status: 'ACTIVE' }),
    });
    // Old row: only renamed — stays INACTIVE with its synthetic phone and its history.
    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'user-old' }, data: { name: '(former) XSR-1' } });
    // The position is re-pointed at the new login, made active.
    expect(tx.salesUser.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ userId: 'user-0', isActive: true }) }),
    );
    // Old login signed out again after commit (belt-and-braces).
    expect(result.vacatedUserIds).toEqual(['user-old']);
  });

  it('re-uploading an already-vacant position as vacant again is a no-op for push/K3', async () => {
    const employees = [emp({ id: 'XSR-1', status: 'PLACEHOLDER' as HierarchyEmployee['status'], name: undefined, mobile: '' })];
    const { tx } = makeTx([], {
      'XSR-1': { userId: 'user-1', user: { phone: syntheticPlaceholderPhone('XSR-1'), status: 'INACTIVE' } },
    });
    const result = await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(result.vacatedUserIds).toEqual([]);
    expect(tx.pushSubscription.deleteMany).not.toHaveBeenCalled();
    expect(tx.user.create).not.toHaveBeenCalled();
  });
});

describe('buildLevelRows — tenant-aware level names (Bajaj rename)', () => {
  it('Deoleo (and no-clientId): name = the config roleLabel, codes unchanged — byte-identical', () => {
    const rows = buildLevelRows(DEOLEO_HIERARCHY, 'deoleo');
    expect(rows).toEqual([
      { code: 'XSR', name: 'XSR', level: 1 },
      { code: 'SO', name: 'SO', level: 2 },
      { code: 'ASM', name: 'ASM', level: 3 },
      { code: 'RSM', name: 'RSM', level: 4 },
      { code: 'ZNM', name: 'ZNM', level: 5 },
      { code: 'NSM', name: 'NSM', level: 6 },
    ]);
    // Omitting clientId is identical to the pre-rename behaviour.
    expect(buildLevelRows(DEOLEO_HIERARCHY)).toEqual(rows);
  });

  it('Bajaj: persists the bajaj DISPLAY label as name, codes unchanged — even if the caller passes DEOLEO_HIERARCHY', () => {
    const expected = [
      { code: 'XSR', name: 'ISR', level: 1 },
      { code: 'SO', name: 'SO', level: 2 },
      { code: 'ASM', name: 'ASM', level: 3 },
      { code: 'RSM', name: 'SM', level: 4 },
      { code: 'ZNM', name: 'ZH', level: 5 },
      { code: 'NSM', name: 'NSM', level: 6 },
    ];
    // The bajaj config already carries bajaj labels…
    expect(buildLevelRows(BAJAJ_HIERARCHY, 'bajaj')).toEqual(expected);
    // …and a bajaj clientId forces bajaj labels even when the caller hands DEOLEO_HIERARCHY
    // (the real caller hardcodes DEOLEO_HIERARCHY; the bajaj remap keys on the unchanged code).
    expect(buildLevelRows(DEOLEO_HIERARCHY, 'bajaj')).toEqual(expected);
  });

  it('hierarchyConfigForTenant resolves bajaj → BAJAJ_HIERARCHY, else DEOLEO_HIERARCHY', () => {
    expect(hierarchyConfigForTenant('bajaj')).toBe(BAJAJ_HIERARCHY);
    expect(hierarchyConfigForTenant('deoleo')).toBe(DEOLEO_HIERARCHY);
    expect(hierarchyConfigForTenant(null)).toBe(DEOLEO_HIERARCHY);
  });
});

// ─── ZTMSE (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) ──────────────────────────
describe('persistHierarchy — zonal side level (ZTMSE)', () => {
  const ZONAL = { id: 'lvl-zonal', code: 'ZONAL', name: 'ZTMSE' };
  const chain = () => [
    emp({ id: 'N1', roleCode: 'NSM', mobile: '9900000001' }),
    emp({ id: 'Z1', roleCode: 'ZNM', reportsToId: 'N1', mobile: '9900000002' }),
    emp({ id: 'X1', roleCode: 'XSR', reportsToId: 'Z1', mobile: '9900000003' }),
  ];

  it('Deoleo / Bajaj (no side level): the park + level upserts + reporting writes are exactly as before, no zonal reads', async () => {
    for (const client of ['deoleo', 'bajaj']) {
      const { tx } = makeTx([]);
      const result = await persistHierarchy(client, chain(), DEOLEO_HIERARCHY, tx);
      expect(tx.salesHierarchyLevel.updateMany).toHaveBeenCalledWith({
        where: { clientId: client, level: { gte: 0 }, code: { notIn: ['ZONAL'] } },
        data: { level: { decrement: 1_000_000 } },
      });
      expect(tx.salesHierarchyLevel.upsert).toHaveBeenCalledTimes(6);
      expect(tx.salesUser.findMany).not.toHaveBeenCalled(); // no upload-rule read, no re-sync
      expect(result).not.toHaveProperty('zonalReportingResynced');
      expect(Object.keys(result).sort()).toEqual(
        ['levelsUpserted', 'placeholders', 'reportingLinksSet', 'salesUsersUpserted', 'usersUpserted', 'vacatedUserIds'].sort(),
      );
      // Users keep their ladder roles.
      expect(tx.user.create.mock.calls.map((c: any[]) => c[0].data.role)).toEqual(['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ISR']);
    }
  });

  it('a ZONAL row on a tenant WITHOUT the level → 400 (never a silent skip)', async () => {
    const { tx } = makeTx([]);
    await expect(
      persistHierarchy('deoleo', [...chain(), emp({ id: 'ZT1', roleCode: 'ZONAL', mobile: '9900000009' })], DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/ZT1 has the zonal admin level, but the zonal admin level is not turned on/);
    expect(tx.salesUser.upsert).not.toHaveBeenCalled();
  });

  it('with the level: an EXISTING live ZTMSE row passes through on the side level with a ZONAL_ADMIN login; the side level is never parked', async () => {
    const { tx } = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [[{
        employeeCode: 'ZT1', deletedAt: null, hierarchyLevel: { code: 'ZONAL' },
        user: { name: 'Anil', phone: '9900000009', status: 'ACTIVE' }, reportingTo: { employeeCode: 'N1' },
      }], []],
    });
    const result = await persistHierarchy(
      'pladis',
      [...chain(), emp({ id: 'ZT1', roleCode: 'zonal', reportsToId: 'N1', mobile: '9900000009' })],
      DEOLEO_HIERARCHY,
      tx,
    );
    expect(tx.salesHierarchyLevel.updateMany.mock.calls[0][0].where.code).toEqual({ notIn: ['ZONAL'] });
    expect(tx.salesHierarchyLevel.upsert).toHaveBeenCalledTimes(6); // ladder only — the side level is not re-written
    const zt = tx.user.create.mock.calls.find((c: any[]) => c[0].data.phone === '9900000009');
    expect(zt[0].data.role).toBe('ZONAL_ADMIN');
    expect(tx.salesUser.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clientId_employeeCode: { clientId: 'pladis', employeeCode: 'ZT1' } },
        create: expect.objectContaining({ hierarchyLevelId: 'lvl-zonal' }),
        update: expect.not.objectContaining({ zoneZnmId: expect.anything() }), // zone link is never touched by a save
      }),
    );
    expect(result.zonalReportingResynced).toBe(0);
  });

  it('refuses turning an existing ZTMSE into a chain row (the download→upload round trip can never make it an XSR)', async () => {
    const { tx } = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [[{ employeeCode: 'ZT1', hierarchyLevel: { code: 'ZONAL' } }]],
    });
    await expect(
      persistHierarchy('pladis', [...chain(), emp({ id: 'ZT1', roleCode: 'XSR', reportsToId: 'Z1', mobile: '9900000009' })], DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/ZT1 is a ZTMSE — manage ZTMSEs in the ZTMSE panel/);
    expect(tx.salesUser.upsert).not.toHaveBeenCalled();
  });

  it('refuses turning a chain person into a ZTMSE by upload', async () => {
    const { tx } = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [[{ employeeCode: 'X1', hierarchyLevel: { code: 'XSR' } }]],
    });
    await expect(
      persistHierarchy('pladis', [chain()[0], chain()[1], emp({ id: 'X1', roleCode: 'ZONAL', mobile: '9900000003' })], DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/X1 is in the reporting chain and cannot be turned into a ZTMSE/);
  });

  it('refuses anyone reporting to a ZTMSE (in the file or an existing one), and a ZTMSE reporting to a non-NSM', async () => {
    const reportsToFileZt = makeTx([], {}, { sideLevels: [ZONAL], salesUserFindMany: [[]] });
    await expect(
      persistHierarchy(
        'pladis',
        [...chain(), emp({ id: 'ZT1', roleCode: 'ZONAL', mobile: '9900000009' }), emp({ id: 'X2', roleCode: 'XSR', reportsToId: 'ZT1', mobile: '9900000010' })],
        DEOLEO_HIERARCHY,
        reportsToFileZt.tx,
      ),
    ).rejects.toThrow(/X2 cannot report to ZT1: a ZTMSE is a side position/);

    const reportsToDbZt = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [[{ employeeCode: 'ZT9', hierarchyLevel: { code: 'ZONAL' } }]],
    });
    await expect(
      persistHierarchy('pladis', [...chain(), emp({ id: 'X2', roleCode: 'XSR', reportsToId: 'ZT9', mobile: '9900000010' })], DEOLEO_HIERARCHY, reportsToDbZt.tx),
    ).rejects.toThrow(/X2 cannot report to ZT9/);

    const ztUnderZnm = makeTx([], {}, { sideLevels: [ZONAL], salesUserFindMany: [[]] });
    await expect(
      persistHierarchy('pladis', [...chain(), emp({ id: 'ZT1', roleCode: 'ZONAL', reportsToId: 'Z1', mobile: '9900000009' })], DEOLEO_HIERARCHY, ztUnderZnm.tx),
    ).rejects.toThrow(/ZTMSE ZT1 can only report to an NSM \(or nobody\) — it reports to Z1/);
  });

  it('after the save, every live ZTMSE is re-synced to the NSM above its zone (same tx); unchanged rows are not written', async () => {
    const now = new Date();
    const edges = [
      { id: 'n1', reportingToId: null, isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'n2', reportingToId: null, isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'z1', reportingToId: 'n2', isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'ZNM' } },
      // moved: its ZNM now sits under n2 → re-pointed n1 → n2
      { id: 'zt1', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: 'z1', hierarchyLevel: { code: 'ZONAL' } },
      // already right → no write
      { id: 'zt2', reportingToId: 'n2', isActive: true, deletedAt: null, zoneZnmId: 'z1', hierarchyLevel: { code: 'ZONAL' } },
      // no zone → reports to nobody
      { id: 'zt3', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'ZONAL' } },
      // zone points at a non-ZNM → nobody
      { id: 'zt4', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: 'n1', hierarchyLevel: { code: 'ZONAL' } },
      // removed → untouched
      { id: 'zt5', reportingToId: 'n1', isActive: false, deletedAt: now, zoneZnmId: 'z1', hierarchyLevel: { code: 'ZONAL' } },
    ];
    const { tx } = makeTx([], {}, { sideLevels: [ZONAL], salesUserFindMany: [[], edges] });
    const result = await persistHierarchy('pladis', chain(), DEOLEO_HIERARCHY, tx);
    const zonalWrites = tx.salesUser.update.mock.calls.map((c: any[]) => c[0]).filter((a: any) => a.where.id.startsWith('zt'));
    expect(zonalWrites).toEqual([
      { where: { id: 'zt1' }, data: { reportingToId: 'n2' } },
      { where: { id: 'zt3' }, data: { reportingToId: null } },
      { where: { id: 'zt4' }, data: { reportingToId: null } },
    ]);
    expect(result.zonalReportingResynced).toBe(3);
  });
});

describe('persistHierarchy — zonal rows are PANEL ONLY (review B #3)', () => {
  const ZONAL = { id: 'lvl-zonal', code: 'ZONAL', name: 'ZTMSE' };
  const base = () => [
    emp({ id: 'N1', roleCode: 'NSM', mobile: '9900000001' }),
    emp({ id: 'Z1', roleCode: 'ZNM', reportsToId: 'N1', mobile: '9900000002' }),
  ];

  it('a NEW ZONAL row → 400 "add or restore … from the … panel"; nothing written', async () => {
    const { tx } = makeTx([], {}, { sideLevels: [ZONAL], salesUserFindMany: [[]] });
    await expect(
      persistHierarchy('pladis', [...base(), emp({ id: 'ZT9', roleCode: 'ZONAL', mobile: '9900000009' })], DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(
      "Upload rejected — ZT9: add a ZTMSE from the ZTMSE panel. A removed ZTMSE can't be brought back by upload — add them as a new ZTMSE with a new ID.",
    );
    expect(tx.salesUser.upsert).not.toHaveBeenCalled();
  });

  it('a REMOVED ZTMSE in the file → 400 (the PUT never revives one)', async () => {
    const { tx } = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [[{ employeeCode: 'ZT1', deletedAt: new Date(), hierarchyLevel: { code: 'ZONAL' } }]],
    });
    await expect(
      persistHierarchy('pladis', [...base(), emp({ id: 'ZT1', roleCode: 'ZONAL', mobile: '9900000009' })], DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow(/ZT1: add a ZTMSE from the ZTMSE panel\. A removed ZTMSE can't be brought back by upload — add them as a new ZTMSE with a new ID/);
  });

  it('a live ZTMSE reporting to an existing NSM that is NOT in the file passes (checked against the tenant tree)', async () => {
    const { tx } = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [
        [
          {
            employeeCode: 'ZT1', deletedAt: null, hierarchyLevel: { code: 'ZONAL' },
            user: { name: 'Anil', phone: '9900000009', status: 'ACTIVE' }, reportingTo: { employeeCode: 'N7' },
          },
          { employeeCode: 'N7', deletedAt: null, hierarchyLevel: { code: 'NSM' } },
          { employeeCode: 'R7', deletedAt: null, hierarchyLevel: { code: 'RSM' } },
        ],
        [],
      ],
    });
    await expect(
      persistHierarchy('pladis', [...base(), emp({ id: 'ZT1', roleCode: 'ZONAL', reportsToId: 'N7', mobile: '9900000009' })], DEOLEO_HIERARCHY, tx),
    ).resolves.toBeDefined();
    // The tree read covers the manager codes too, tenant-scoped.
    expect(tx.salesUser.findMany.mock.calls[0][0].where.clientId).toBe('pladis');
    expect(tx.salesUser.findMany.mock.calls[0][0].where.OR[0].employeeCode.in).toEqual(expect.arrayContaining(['ZT1', 'N7']));

    const bad = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [[
        {
          employeeCode: 'ZT1', deletedAt: null, hierarchyLevel: { code: 'ZONAL' },
          user: { name: 'Anil', phone: '9900000009', status: 'ACTIVE' }, reportingTo: { employeeCode: 'R7' },
        },
        { employeeCode: 'R7', deletedAt: null, hierarchyLevel: { code: 'RSM' } },
      ]],
    });
    await expect(
      persistHierarchy('pladis', [...base(), emp({ id: 'ZT1', roleCode: 'ZONAL', reportsToId: 'R7', mobile: '9900000009' })], DEOLEO_HIERARCHY, bad.tx),
    ).rejects.toThrow(/can only report to an NSM/);
  });
});

describe('persistHierarchy — a live ZTMSE is carried through UNCHANGED (final review #1, #3)', () => {
  const ZONAL = { id: 'lvl-zonal', code: 'ZONAL', name: 'ZTMSE' };
  const base = () => [
    emp({ id: 'N1', roleCode: 'NSM', mobile: '9900000001' }),
    emp({ id: 'Z1', roleCode: 'ZNM', reportsToId: 'N1', mobile: '9900000002' }),
  ];
  const dbZt = {
    employeeCode: 'ZT1', deletedAt: null, hierarchyLevel: { code: 'ZONAL' },
    user: { name: 'Tara', phone: '9900000009', status: 'ACTIVE' }, reportingTo: { employeeCode: 'N1' },
  };
  const ztRow = (o: Partial<HierarchyEmployee> = {}) =>
    emp({ id: 'ZT1', roleCode: 'ZONAL', name: 'Tara', mobile: '9900000009', reportsToId: 'N1', ...o });
  const run = (row: HierarchyEmployee, db: object = dbZt) => {
    const { tx } = makeTx([], {}, { sideLevels: [ZONAL], salesUserFindMany: [[db], []] });
    return { tx, p: persistHierarchy('pladis', [...base(), row], DEOLEO_HIERARCHY, tx) };
  };

  it('unchanged → passes', async () => {
    await expect(run(ztRow()).p).resolves.toBeDefined();
  });

  it.each([
    ['name', { name: 'Tara K' }],
    ['mobile', { mobile: '9900000088' }],
    ['vacate (PLACEHOLDER)', { name: null, mobile: null, status: 'PLACEHOLDER' as HierarchyEmployee['status'] }],
    ['reports-to', { reportsToId: null }],
  ])('a change to the %s → "change a ZTMSE on the ZTMSE panel", nothing written', async (_l, o) => {
    const { tx, p } = run(ztRow(o as Partial<HierarchyEmployee>));
    await expect(p).rejects.toThrow('Upload rejected — ZT1: change a ZTMSE on the ZTMSE panel.');
    expect(tx.salesUser.upsert).not.toHaveBeenCalled();
  });

  it('a vacant ZTMSE carried as vacant → passes', async () => {
    const vacantDb = { ...dbZt, user: { name: '(vacant) ZT1', phone: '__vacant__:ZT1', status: 'INACTIVE' } };
    await expect(run(ztRow({ name: null, mobile: null, status: 'PLACEHOLDER' as HierarchyEmployee['status'] }), vacantDb).p).resolves.toBeDefined();
  });

  it("a chain row reusing a REMOVED ZTMSE's ID → \"<code> belonged to a removed ZTMSE — use a new ID\"", async () => {
    const { tx } = makeTx([], {}, {
      sideLevels: [ZONAL],
      salesUserFindMany: [[{ ...dbZt, deletedAt: new Date() }]],
    });
    await expect(
      persistHierarchy('pladis', [...base(), emp({ id: 'ZT1', roleCode: 'XSR', reportsToId: 'Z1', mobile: '9900000077' })], DEOLEO_HIERARCHY, tx),
    ).rejects.toThrow('Upload rejected — ZT1 belonged to a removed ZTMSE — use a new ID.');
  });
});

describe('mapRoleCodeToUserRole — ZONAL', () => {
  it('ZONAL → ZONAL_ADMIN (trim / case); the ladder mapping is unchanged', () => {
    expect(mapRoleCodeToUserRole('ZONAL')).toBe('ZONAL_ADMIN');
    expect(mapRoleCodeToUserRole(' zonal ')).toBe('ZONAL_ADMIN');
    expect(['NSM', 'ZNM', 'RSM', 'ASM', 'SO', 'XSR', 'WHATEVER'].map(mapRoleCodeToUserRole)).toEqual([
      'SALES_HO', 'SALES_STATE_HEAD', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'SALES_ISR',
    ]);
  });
});

describe('displayablePhone', () => {
  it('blanks the synthetic vacant placeholder and null; keeps a real number', () => {
    expect(displayablePhone('__vacant__:E123')).toBe('');
    expect(displayablePhone(null)).toBe('');
    expect(displayablePhone(undefined)).toBe('');
    expect(displayablePhone('9876543210')).toBe('9876543210');
  });
});

// ─── Vacant logins (owner-approved PLATFORM-WIDE 2026-12-22) ──────────────────────────────────────────────────────────
// Prod: rows named "Vacant" became ACTIVE logins that KYC approvals were routed to and stuck on. Rows whose NAME is a
// vacant name now get the existing vacant-position (VACATE) treatment; a named row with no phone stays as before (ACTIVE,
// same User) and is reported as "can't log in or approve until a phone is added" (owner revision 2026-12-22).

describe('vacant logins — matchers', () => {
  // (isVacantDisplayName itself is pinned by its own suite on fix/followup-staging-findings — same matcher.)
  it('vacant-name variants make a login vacant; real names do not', () => {
    const login = (name: string) => ({ name, phone: '9900000001', status: 'ACTIVE' });
    for (const n of ['Vacant', 'VACANT', 'vacant - North', '(vacant) SO002', 'VACANT_ASM', 'Vacant1', 'Vacancy', 'Position Vacant', 'post_vacant']) {
      expect([n, isVacantLogin(login(n))]).toEqual([n, true]);
    }
    for (const n of ['Vacanti Rao', 'Vacantha Kumar', 'Anil']) {
      expect([n, isVacantLogin(login(n))]).toEqual([n, false]);
    }
  });

  it('isVacantLogin: not ACTIVE / blank or synthetic phone / vacant name → true; a real person → false; unknown → false', () => {
    expect(isVacantLogin({ name: 'Anil', phone: '9900000001', status: 'ACTIVE' })).toBe(false);
    expect(isVacantLogin({ name: 'Anil', phone: '9900000001', status: 'INACTIVE' })).toBe(true);
    expect(isVacantLogin({ name: 'Anil', phone: '__vacant__:SO1', status: 'ACTIVE' })).toBe(true);
    expect(isVacantLogin({ name: 'Anil', phone: '', status: 'ACTIVE' })).toBe(true);
    expect(isVacantLogin({ name: 'Anil', phone: null, status: 'ACTIVE' })).toBe(true);
    expect(isVacantLogin({ name: 'VACANT', phone: '9900000001', status: 'ACTIVE' })).toBe(true);
    expect(isVacantLogin({ name: 'Vacanti Rao', phone: '9900000001', status: 'ACTIVE' })).toBe(false);
    // Partial select (no phone key) never marks a real person vacant; a missing user is unknown.
    expect(isVacantLogin({ name: 'Anil' })).toBe(false);
    expect(isVacantLogin(null)).toBe(false);
    expect(isVacantLogin(undefined)).toBe(false);
  });

  it('vacantRowReason (revised 2026-12-22): PLACEHOLDER / BLANK (no name + no phone) / VACANT_NAME — a named no-phone row is a PERSON', () => {
    expect(vacantRowReason({ status: 'PLACEHOLDER', name: 'A', mobile: '9900000001' })).toBe('PLACEHOLDER');
    expect(vacantRowReason({ status: 'ACTIVE', name: '', mobile: '' })).toBe('BLANK');
    expect(vacantRowReason({ status: 'ACTIVE', name: null, mobile: '__vacant__:SO1' })).toBe('BLANK');
    expect(vacantRowReason({ status: 'ACTIVE', name: 'Ramesh', mobile: '' })).toBeNull();
    expect(vacantRowReason({ status: 'ACTIVE', name: 'Ramesh', mobile: '__vacant__:SO1' })).toBeNull();
    expect(vacantRowReason({ status: 'ACTIVE', name: 'Vacant', mobile: null })).toBe('VACANT_NAME');
    expect(vacantRowReason({ status: 'ACTIVE', name: 'VACANT_ASM', mobile: '9900000001' })).toBe('VACANT_NAME');
    expect(vacantRowReason({ status: 'ACTIVE', name: 'Anil', mobile: '9900000001' })).toBeNull();
  });

  it('hierarchyVacantWarning: null when none; "named Vacant treated as vacant" + "have no phone — can\'t log in or approve"', () => {
    expect(hierarchyVacantWarning([], [])).toBeNull();
    expect(hierarchyVacantWarning(undefined, undefined)).toBeNull();
    const w = hierarchyVacantWarning(
      [{ employeeCode: 'ASM4', roleCode: 'ASM', name: 'Vacant', phoneIgnored: true }],
      [{ employeeCode: 'SO9', roleCode: 'SO', name: 'Ramesh' }, { employeeCode: 'SO8', roleCode: 'SO', name: 'Suresh' }],
    )!;
    expect(w).toContain('1 position named Vacant treated as vacant: ASM4 (ASM) — phone not saved');
    expect(w).toContain("2 employees have no phone — they can't log in or approve until a phone is added: SO9 Ramesh (SO), SO8 Suresh (SO)");
    expect(hierarchyVacantWarning(undefined, [{ employeeCode: 'SO9', roleCode: 'SO', name: 'Ramesh' }])).toContain('1 employee has no phone');
  });
});

describe('persistHierarchy — vacant logins get the vacant-position treatment', () => {
  const VACANT = 'ACTIVE' as HierarchyEmployee['status'];

  it('a NEW named row with a blank phone → today\'s behaviour (ACTIVE login, synthetic phone, active position), reported as no-phone', async () => {
    const { tx, upsertedUserPhones } = makeTx([]);
    const result = await persistHierarchy(CLIENT, [emp({ id: 'SO9', roleCode: 'SO', name: 'Ramesh', mobile: '', status: VACANT })], DEOLEO_HIERARCHY, tx);
    expect(upsertedUserPhones).toEqual([syntheticPlaceholderPhone('SO9')]);
    expect(tx.user.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: 'Ramesh', status: 'ACTIVE', role: 'SALES_SO' }) });
    expect(tx.salesUser.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ isActive: true, hierarchyLevelId: 'lvl-SO' }) }),
    );
    expect(result.placeholders).toBe(0);
    expect(result).not.toHaveProperty('treatedAsVacant');
    expect(result.noPhone).toEqual([{ employeeCode: 'SO9', roleCode: 'SO', name: 'Ramesh' }]);
  });

  it('an EXISTING named no-phone employee re-uploaded unchanged → the SAME User updated in place (ACTIVE), no session revoke, no push wipe', async () => {
    const { tx } = makeTx([], { SO9: { userId: 'user-so9', user: { phone: '__vacant__:SO9', status: 'ACTIVE' } } });
    const result = await persistHierarchy(
      CLIENT,
      [emp({ id: 'SO9', roleCode: 'SO', name: 'Ramesh', mobile: '__vacant__:SO9', status: VACANT })],
      DEOLEO_HIERARCHY,
      tx,
    );
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'user-so9' },
      data: { phone: syntheticPlaceholderPhone('SO9'), name: 'Ramesh', role: 'SALES_SO', status: 'ACTIVE' },
    });
    expect(result.vacatedUserIds).toEqual([]);
    expect(tx.pushSubscription.deleteMany).not.toHaveBeenCalled();
    const soUpsert = tx.salesUser.upsert.mock.calls[0][0];
    expect(soUpsert.update).toEqual(expect.objectContaining({ userId: 'user-so9', isActive: true }));
    expect(result.noPhone).toEqual([{ employeeCode: 'SO9', roleCode: 'SO', name: 'Ramesh' }]);
  });

  it('the PROD shape: an EXISTING ACTIVE "Vacant" login with the synthetic phone → VACATE (cleared, push deleted, sessions revoked, position + level + reporting kept)', async () => {
    const employees = [
      emp({ id: 'ASM1', roleCode: 'ASM', name: 'Real ASM', mobile: '9900000003' }),
      emp({ id: 'SO9', roleCode: 'SO', reportsToId: 'ASM1', name: 'Vacant', mobile: '__vacant__:SO9', status: VACANT }),
    ];
    const { tx } = makeTx([], {
      ASM1: { userId: 'user-asm', user: { phone: '9900000003', status: 'ACTIVE' } },
      SO9: { userId: 'user-so9', user: { phone: '__vacant__:SO9', status: 'ACTIVE' } },
    });
    const result = await persistHierarchy(CLIENT, employees, DEOLEO_HIERARCHY, tx);
    expect(result.vacatedUserIds).toEqual(['user-so9']);
    expect(tx.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-so9' } });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'user-so9' },
      data: expect.objectContaining({
        phone: syntheticPlaceholderPhone('SO9'), name: '(vacant) SO9', status: 'INACTIVE',
        email: null, avatarUrl: null, preferredLanguage: 'en', fcmToken: null, role: 'SALES_SO',
      }),
    });
    const soUpsert = tx.salesUser.upsert.mock.calls.find((c: any[]) => c[0].where.clientId_employeeCode.employeeCode === 'SO9')[0];
    expect(soUpsert.update).toEqual(expect.objectContaining({ isActive: false, hierarchyLevelId: 'lvl-SO', deletedAt: null }));
    // Reporting line kept (second pass), the real ASM untouched (stays ACTIVE with its phone).
    expect(tx.salesUser.update).toHaveBeenCalledWith(expect.objectContaining({ data: { reportingToId: expect.stringMatching(/^su-ASM1-/) } }));
    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'user-asm' }, data: expect.objectContaining({ phone: '9900000003', status: 'ACTIVE' }) });
    expect(result.treatedAsVacant).toEqual([{ employeeCode: 'SO9', roleCode: 'SO', name: 'Vacant', phoneIgnored: false }]);
    expect(result).not.toHaveProperty('noPhone');
  });

  it('a "VACANT_ASM" row WITH a real-looking phone → vacant, the phone is NOT saved nor checked for conflicts, flagged phoneIgnored', async () => {
    const { tx, upsertedUserPhones } = makeTx([]);
    const result = await persistHierarchy(CLIENT, [emp({ id: 'ASM4', roleCode: 'ASM', name: 'VACANT_ASM', mobile: '9811111111' })], DEOLEO_HIERARCHY, tx);
    expect(tx.user.findMany).not.toHaveBeenCalled(); // no phone reservation check for a vacant row
    expect(upsertedUserPhones).toEqual([syntheticPlaceholderPhone('ASM4')]);
    expect(tx.user.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: '(vacant) ASM4', status: 'INACTIVE' }) });
    expect(result.treatedAsVacant).toEqual([{ employeeCode: 'ASM4', roleCode: 'ASM', name: 'VACANT_ASM', phoneIgnored: true }]);
  });

  it('a real person ("Vacanti Rao", real phone) stays ACTIVE; plain blank rows are vacant but not listed (no treatedAsVacant key)', async () => {
    const { tx } = makeTx([]);
    const result = await persistHierarchy(
      CLIENT,
      [
        emp({ id: 'XSR-1', name: 'Vacanti Rao', mobile: '9900000001' }),
        emp({ id: 'XSR-2', status: 'PLACEHOLDER' as HierarchyEmployee['status'], name: null, mobile: null }),
        emp({ id: 'XSR-3', name: null, mobile: '' }),
      ],
      DEOLEO_HIERARCHY,
      tx,
    );
    expect(tx.user.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: 'Vacanti Rao', phone: '9900000001', status: 'ACTIVE' }) });
    expect(result.placeholders).toBe(2);
    expect(result).not.toHaveProperty('treatedAsVacant');
    expect(result).not.toHaveProperty('noPhone');
  });
});
