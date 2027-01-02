/**
 * Spin-the-Wheel migrations, SQL and lock helper on an in-memory Postgres (PGlite) with the REAL Prisma client.
 * The spin tables Prisma's own DDL creates are dropped and re-created by the real migration, so everything below runs
 * against exactly what `migrate deploy` will build. PGlite is ONE connection: this proves constraints, SQL and lock
 * statements, NOT behaviour between two sessions — that needs the real-Postgres race tests (plan §12).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { migrationSql, startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { countUnchosenByTier, effectiveClaimStatusSql, lockSpinRows, isCampaignStopped, isSpinLockConflict, spinStoppedSql, SpinLockTargetMissingError, withSpinTx } from './index';

const CORE = '20261225100100_spin_wheel_core';
const TERMS = '20261227100000_spin_entry_terms_acceptance';
const OTP = '20261225100000_otp_purpose_spin_outlet';
const HOUR = 3_600_000;
const NOW = Date.now();
const START = new Date(NOW - HOUR);
const END = new Date(NOW + HOUR);
const HASH = 'a'.repeat(64);

let pg: PglitePrisma;
const sql = (text: string) => pg.pool.query(text);

/** Columns, indexes and constraints of the spin tables, as comparable lines. */
async function shape(): Promise<string[]> {
  const { rows } = await sql(`
    SELECT 'col ' || table_name || '.' || column_name || ' ' || udt_name || ' ' || is_nullable || ' ' || COALESCE(column_default, '') || ' ' || COALESCE(datetime_precision::text, '') || ' ' || COALESCE(numeric_precision::text, '') || ',' || COALESCE(numeric_scale::text, '') AS s
      FROM information_schema.columns WHERE table_name LIKE 'spin\\_%'
    UNION ALL SELECT 'idx ' || indexdef FROM pg_indexes WHERE tablename LIKE 'spin\\_%'
    UNION ALL SELECT 'con ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid::regclass::text LIKE 'spin\\_%' AND contype IN ('p', 'f', 'c')
    UNION ALL SELECT 'enum ' || t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname LIKE 'Spin%' GROUP BY t.typname
    ORDER BY 1`);
  return rows.map((r: { s: string }) => r.s);
}

let prismaShape: string[] = [];

beforeAll(async () => {
  pg = await startPglitePrisma();
  prismaShape = await shape();
  const { rows: tables } = await sql(`SELECT tablename FROM pg_tables WHERE tablename LIKE 'spin\\_%'`);
  await sql(`DROP TABLE ${tables.map((t: { tablename: string }) => `"${t.tablename}"`).join(', ')} CASCADE`);
  const { rows: types } = await sql(`SELECT typname FROM pg_type WHERE typname LIKE 'Spin%' AND typtype = 'e'`);
  await sql(`DROP TYPE ${types.map((t: { typname: string }) => `"${t.typname}"`).join(', ')}`);
  await sql(migrationSql(CORE));
  await sql(migrationSql(TERMS));
  await seed();
}, 240_000);

afterAll(async () => {
  await pg?.close();
}, 60_000);

/** Client a: campaign c1 (live) with tiers t1 + t2. Client b: campaign c2. e1 has won; e2 has not. */
async function seed(): Promise<void> {
  const p = pg.prisma;
  const c1 = { clientId: 'a', campaignId: 'c1' };
  await p.spinCampaign.createMany({
    data: [
      { id: 'c1', clientId: 'a', code: 'one', name: 'One', status: 'LIVE', startAt: START, endAt: END, createdById: 'u' },
      { id: 'c2', clientId: 'b', code: 'one', name: 'Two', createdById: 'u' },
    ],
  });
  await p.spinTier.createMany({
    data: [
      { id: 't1', ...c1, name: 'Gold', nameKey: 'GOLD' },
      { id: 't2', ...c1, name: 'Silver', nameKey: 'SILVER' },
      { id: 't9', clientId: 'b', campaignId: 'c2', name: 'Gold', nameKey: 'GOLD' },
    ],
  });
  await p.spinRule.createMany({
    data: [
      { id: 'r1', ...c1, tierId: 't1', zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 5000, cap: 3, winners: 1 },
      { id: 'r2', ...c1, tierId: 't1', zoneName: 'South', zoneKey: 'SOUTH', winChanceBp: 0, cap: 0 },
      { id: 'r3', ...c1, tierId: 't2', zoneName: 'North', zoneKey: 'NORTH', winChanceBp: 10000, cap: 1 },
    ],
  });
  await p.spinPrize.createMany({
    data: [
      { id: 'p2', ...c1, tierId: 't1', name: 'Fan', valuePaise: 9_007_199_254_740_993n, stock: 2 },
      { id: 'p1', ...c1, tierId: 't1', name: 'Mixer', valuePaise: 250000n, stock: 5, reserved: 2, lostUnits: 1 },
      { id: 'p3', ...c1, tierId: 't2', name: 'Lamp', valuePaise: 100n, stock: 1 },
    ],
  });
  const entry = { ...c1, name: 'Shop', tierId: 't1', zoneName: 'North', zoneKey: 'NORTH', spinsTotal: 3, createdById: 'u' };
  await p.spinEntry.createMany({
    data: [
      { id: 'e1', ...entry, outletKey: 'M:9876543210', mobile: '9876543210', spinsUsed: 1 },
      { id: 'e2', ...entry, outletKey: 'ID:AB1', outletCode: 'ab1', mobile: '9876543211' },
      { id: 'e3', ...entry, outletKey: 'ID:AB2', outletCode: 'AB2', mobile: '9876543211' },
    ],
  });
  await p.spinPlay.create({ data: { id: 'pl1', ...c1, entryId: 'e1', seq: 1, requestKey: 'k1', result: 'WIN', chanceBp: 5000, door: 'LINK' } });
  await p.spinWin.create({
    data: { id: 'w1', ...c1, entryId: 'e1', playId: 'pl1', tierId: 't1', tierName: 'Gold', ruleId: 'r1', zoneKey: 'NORTH', zoneName: 'North' },
  });
  await p.spinSession.create({ data: { id: 's1', ...c1, tokenHash: HASH, mobile: '9876543210', otpCodeId: 'o1', expiresAt: END } });
  await p.spinRateLimit.create({ data: { id: 'l1', ...c1, scope: 'LOOKUP_IP', subject: 'h', windowStart: START } });
  await p.spinChange.create({ data: { id: 'h1', ...c1, action: 'CLAIM_CHECK', entityType: 'WIN', entityId: 'w1', winId: 'w1' } });
}

const GIFT = `"prizeId" = 'p1', "prizeName" = 'Mixer', "prizeValuePaise" = 250000, "chosenAt" = now()`;
const CHOSEN = `"claimStatus" = 'CHOSEN', ${GIFT}`;
const DETAILS = `"claimantName" = 'Asha', "address" = '1 Main Rd', "panNumber" = 'ABCDE1234F', "panImageKey" = 'k.jpg'`;
const DISPATCH = (id: string, attempt: number, extra = { cols: '', vals: '' }) =>
  `INSERT INTO spin_dispatches (id, "clientId", "campaignId", "winId", "attemptNo", "prizeId", "dispatchedAt", "dispatchedById", "recipientName", "recipientMobile", "recipientAddress", "updatedAt"${extra.cols})
   VALUES ('${id}', 'a', 'c1', 'w1', ${attempt}, 'p1', now(), 'u', 'Asha', '9876543210', '1 Main Rd', now()${extra.vals})`;
const PLAY = (id: string, entryId: string, seq: number, key: string, result: string, reason: string, forced = false) =>
  `INSERT INTO spin_plays (id, "clientId", "campaignId", "entryId", seq, "requestKey", result, "lossReason", "forcedLoss", "chanceBp", door)
   VALUES ('${id}', 'a', 'c1', '${entryId}', ${seq}, '${key}', '${result}', ${reason}, ${forced}, 0, 'LINK')`;

/** Runs statements in a transaction that is always rolled back, so tests do not affect each other. */
async function inRollback(statements: string[]): Promise<void> {
  const client = await pg.pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of statements) await client.query(s);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('migrations', () => {
  it('build exactly what schema.prisma describes, plus only the hand-written CHECKs and partial uniques', async () => {
    const migrated = await shape();
    expect(prismaShape.length).toBeGreaterThan(200);
    expect(prismaShape.filter((l) => !migrated.includes(l))).toEqual([]);
    const extra = migrated.filter((l) => !prismaShape.includes(l));
    expect(extra.filter((l) => !/ CHECK /.test(l) && !/ WHERE /.test(l))).toEqual([]);
    expect(extra.filter((l) => / CHECK /.test(l))).toHaveLength(28);
    expect(extra.filter((l) => / WHERE /.test(l))).toHaveLength(2);
  });

  it('the OTP value is added to an enum that lacks it, and a second run is harmless', async () => {
    await sql(`CREATE SCHEMA otp_probe; SET search_path = otp_probe; CREATE TYPE "OtpPurpose" AS ENUM ('LOGIN')`);
    try {
      await sql(migrationSql(OTP));
      await sql(migrationSql(OTP));
      const { rows } = await sql(`SELECT enum_range(NULL::otp_probe."OtpPurpose")::text AS v`);
      expect(rows).toEqual([{ v: '{LOGIN,SPIN_OUTLET}' }]);
    } finally {
      await sql(`SET search_path = public`);
    }
  });
});

describe('bad rows are rejected', () => {
  const update = (table: string, id: string, set: string) => `UPDATE ${table} SET ${set} WHERE id = '${id}'`;
  const REJECTED: Array<[string, string]> = [
    ['spin_campaigns_code_format', update('spin_campaigns', 'c1', `code = 'One'`)],
    ['spin_campaigns_dates_order', update('spin_campaigns', 'c1', `"endAt" = "startAt"`)],
    ['spin_campaigns_live_has_dates', update('spin_campaigns', 'c2', `status = 'LIVE'`)],
    ['spin_campaigns_live_has_dates', update('spin_campaigns', 'c1', `"endAt" = NULL`)],
    ['spin_campaigns_closed_consistent', update('spin_campaigns', 'c1', `status = 'CLOSED'`)],
    ['spin_campaigns_closed_consistent', update('spin_campaigns', 'c1', `"closedAt" = now()`)],
    ['spin_campaigns_tax_recorded', update('spin_campaigns', 'c1', `"taxTreatment" = 'X'`)],
    ['spin_rules_chance_range', update('spin_rules', 'r1', `"winChanceBp" = 10001`)],
    ['spin_rules_chance_range', update('spin_rules', 'r1', `"winChanceBp" = -1`)],
    ['spin_rules_winners_range', update('spin_rules', 'r1', `winners = 4`)],
    ['spin_rules_winners_range', update('spin_rules', 'r1', `cap = 0`)],
    ['spin_prizes_value_positive', update('spin_prizes', 'p1', `"valuePaise" = 0`)],
    ['spin_prizes_stock_range', update('spin_prizes', 'p1', `reserved = 6`)],
    ['spin_prizes_stock_range', update('spin_prizes', 'p1', `"lostUnits" = 3`)],
    ['spin_prizes_stock_range', update('spin_prizes', 'p2', `reserved = -1, "lostUnits" = -1`)],
    ['spin_entries_spins_range', update('spin_entries', 'e1', `"spinsUsed" = 4`)],
    ['spin_entries_chance_range', update('spin_entries', 'e1', `"winChanceBp" = 10001`)],
    ['spin_entries_mobile_format', update('spin_entries', 'e2', `mobile = '+919876543211'`)],
    ['spin_entries_cases_nonneg', update('spin_entries', 'e1', `"casesPurchased" = -1`)],
    ['spin_entries_outlet_key_format', update('spin_entries', 'e1', `mobile = '9876543219'`)],
    ['spin_entries_outlet_key_format', update('spin_entries', 'e2', `"outletCode" = NULL`)],
    ['spin_entries_outlet_key_format', update('spin_entries', 'e2', `"outletKey" = 'ID:'`)],
    ['spin_entries_link_needs_id_key', update('spin_entries', 'e1', `"outletId" = 'o'`)],
    ['spin_plays_seq_positive', PLAY('x', 'e2', 0, 'x', 'LOSE', `'CHANCE'`)],
    ['spin_plays_loss_reason', PLAY('x', 'e2', 1, 'x', 'LOSE', 'NULL')],
    ['spin_plays_loss_reason', PLAY('x', 'e2', 1, 'x', 'WIN', `'CHANCE'`)],
    ['spin_plays_loss_reason', PLAY('x', 'e2', 1, 'x', 'LOSE', `'CHANCE'`, true)],
    ['spin_plays_loss_reason', PLAY('x', 'e2', 1, 'x', 'LOSE', `'ALREADY_WON'`, false)],
    ['spin_wins_gift_when_chosen', update('spin_wins', 'w1', `"claimStatus" = 'CHOSEN'`)],
    ['spin_wins_gift_when_chosen', update('spin_wins', 'w1', `"prizeId" = 'p1'`)],
    ['spin_wins_details_when_submitted', update('spin_wins', 'w1', `"claimStatus" = 'SUBMITTED', ${GIFT}`)],
    ['spin_wins_pan_format', update('spin_wins', 'w1', `"panNumber" = 'abcde1234f'`)],
    ['spin_wins_fulfilment_needs_claim', update('spin_wins', 'w1', `${CHOSEN}, "fulfilmentStatus" = 'DISPATCHED'`)],
    ['spin_wins_cancel_has_reason', update('spin_wins', 'w1', `"claimStatus" = 'CANCELLED', "cancelledAt" = now(), ${GIFT}`)],
    ['spin_dispatches_attempt_positive', DISPATCH('d', 0)],
    ['spin_dispatches_outcome_complete', DISPATCH('d', 1, { cols: ', outcome', vals: `, 'DELIVERED'` })],
    ['spin_dispatches_parcel_only_failed', DISPATCH('d', 1, { cols: ', "failedParcel"', vals: `, 'LOST'` })],
    ['spin_dispatches_parcel_only_failed', DISPATCH('d', 1, { cols: ', "failedParcel", outcome, "outcomeAt"', vals: `, 'LOST', 'DELIVERED', now()` })],
    ['spin_sessions_token_is_hash', update('spin_sessions', 's1', `"tokenHash" = 'raw-token'`)],
    ['spin_rate_limits_count_nonneg', update('spin_rate_limits', 'l1', `count = -1`)],
    ['spin_changes_reason_required', update('spin_changes', 'h1', `action = 'CLAIM_EDIT'`)],
    ['spin_changes_reason_required', update('spin_changes', 'h1', `action = 'CLAIM_CANCEL', reason = '  '`)],
    // Uniques.
    ['spin_entries_campaignId_outletKey_key', update('spin_entries', 'e3', `"outletKey" = 'ID:AB1'`)],
    ['spin_rules_tierId_zoneKey_key', update('spin_rules', 'r2', `"zoneKey" = 'NORTH'`)],
    ['spin_plays_entryId_requestKey_key', PLAY('x', 'e1', 2, 'k1', 'LOSE', `'ALREADY_WON'`, true)],
    ['spin_plays_entryId_seq_key', PLAY('x', 'e1', 1, 'k2', 'LOSE', `'ALREADY_WON'`, true)],
    ['spin_plays_one_win_per_entry', PLAY('x', 'e1', 2, 'k2', 'WIN', 'NULL')],
    // Rows can never mix clients, campaigns or tiers.
    ['spin_tiers_campaignId_clientId_fkey', update('spin_tiers', 't2', `"clientId" = 'b'`)],
    ['spin_entries_tierId_campaignId_fkey', update('spin_entries', 'e2', `"tierId" = 't9'`)],
    ['spin_wins_prizeId_tierId_fkey', update('spin_wins', 'w1', CHOSEN.replace(`'p1'`, `'p3'`))],
    ['spin_wins_ruleId_tierId_fkey', update('spin_wins', 'w1', `"ruleId" = 'r3'`)],
  ];

  it.each(REJECTED)('%s: %s', async (name, statement) => {
    await expect(inRollback([statement])).rejects.toThrow(name);
  });

  it('one campaign code per client; another client may use the same', async () => {
    const add = (clientId: string) =>
      `INSERT INTO spin_campaigns (id, "clientId", code, name, "createdById", "updatedAt") VALUES ('x', '${clientId}', 'one', 'X', 'u', now())`;
    await expect(inRollback([add('a')])).rejects.toThrow('spin_campaigns_clientId_code_key');
    await inRollback([add('z')]);
  });

  it('one entry per linked outlet, while any number stay unlinked', async () => {
    await sql(`INSERT INTO outlet_types (id, code, name, "updatedAt") VALUES ('ot', 'R', 'Retail', now())`);
    await sql(`INSERT INTO outlets (id, "clientId", "outletTypeId", "outletCode", name, city, state, "updatedAt") VALUES ('o1', 'a', 'ot', 'AB1', 'Shop', 'Pune', 'MH', now())`);
    const link = (id: string) => `UPDATE spin_entries SET "outletId" = 'o1' WHERE id = '${id}'`;
    await expect(inRollback([link('e2'), link('e3')])).rejects.toThrow('spin_entries_campaignId_outletId_key');
    // Deleting the outlet is not blocked by the wheel; the entry stays, unlinked.
    await sql(link('e2'));
    await sql(`DELETE FROM outlets WHERE id = 'o1'`);
    expect(await pg.prisma.spinEntry.findUnique({ where: { id: 'e2' }, select: { outletId: true, outletKey: true } })).toEqual({ outletId: null, outletKey: 'ID:AB1' });
  });

  it('one open dispatch per win; a closed one allows the next', async () => {
    const claim = `UPDATE spin_wins SET ${CHOSEN}, ${DETAILS} WHERE id = 'w1'`;
    await expect(inRollback([claim, DISPATCH('d1', 1), DISPATCH('d2', 2)])).rejects.toThrow('spin_dispatches_one_open');
    await inRollback([claim, DISPATCH('d1', 1), `UPDATE spin_dispatches SET outcome = 'FAILED', "outcomeAt" = now(), "failedParcel" = 'LOST' WHERE id = 'd1'`, DISPATCH('d2', 2)]);
  });
});

describe('good rows are accepted', () => {
  it('a claim can go all the way, be cancelled after a returned parcel, and have its PAN purged', async () => {
    const set = (s: string) => `UPDATE spin_wins SET ${s} WHERE id = 'w1'`;
    await inRollback([
      set(CHOSEN),
      set(`${DETAILS}, "claimStatus" = 'SUBMITTED'`),
      set(`"claimStatus" = 'CHECKED'`),
      set(`"fulfilmentStatus" = 'DISPATCHED'`),
      set(`"claimStatus" = 'SUBMITTED'`), // PAN edited after dispatch: re-check needed
      set(`"claimStatus" = 'CHECKED', "fulfilmentStatus" = 'FAILED'`),
      `SAVEPOINT s`,
      set(`"claimStatus" = 'CANCELLED', "cancelledAt" = now(), "cancelReason" = 'Refused'`),
      `ROLLBACK TO SAVEPOINT s`,
      set(`"fulfilmentStatus" = 'DELIVERED'`),
      set(`"panNumber" = NULL, "panImageKey" = NULL, "piiPurgedAt" = now()`),
    ]);
    await inRollback([set(`"claimStatus" = 'FORFEITED'`), PLAY('x', 'e1', 2, 'k2', 'LOSE', `'ALREADY_WON'`, true)]);
  });

  it('money above 2^53 survives the Prisma client', async () => {
    expect((await pg.prisma.spinPrize.findUniqueOrThrow({ where: { id: 'p2' } })).valuePaise).toBe(9_007_199_254_740_993n);
  });
});

describe('the shared SQL expression', () => {
  const statusAt = async (when?: Date, timeZone = 'UTC') =>
    pg.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('TimeZone', ${timeZone}, true)`;
      const [r] = await tx.$queryRaw<{ s: string; stopped: boolean }[]>`
        SELECT ${effectiveClaimStatusSql('w', 'c', when)} AS s, ${spinStoppedSql('c', when)} AS stopped
          FROM spin_wins w JOIN spin_campaigns c ON c.id = w."campaignId" WHERE w.id = 'w1'`;
      return r;
    });

  it.each(['UTC', 'Asia/Kolkata', 'America/New_York'])('flips exactly at the end instant, whatever the session time zone (%s)', async (tz) => {
    expect(await statusAt(new Date(END.getTime() - 1), tz)).toEqual({ s: 'WON', stopped: false });
    expect(await statusAt(END, tz)).toEqual({ s: 'FORFEITED', stopped: true });
    expect(await statusAt(undefined, tz)).toEqual({ s: 'WON', stopped: false }); // the real clock: ends in an hour
  });

  it('a closed campaign is stopped; one with no end date is not (and never NULL)', async () => {
    await sql(`UPDATE spin_campaigns SET status = 'CLOSED', "closedAt" = now() WHERE id = 'c1'`);
    expect(await statusAt()).toEqual({ s: 'FORFEITED', stopped: true });
    await sql(`UPDATE spin_campaigns SET status = 'LIVE', "closedAt" = NULL WHERE id = 'c1'`);
    const [r] = await pg.prisma.$queryRaw<{ stopped: boolean }[]>`SELECT ${spinStoppedSql('c')} AS stopped FROM spin_campaigns c WHERE id = 'c2'`;
    expect(r.stopped).toBe(false);
  });

  it('agrees with isCampaignStopped for every status around the end instant; a draft stops only when closed', async () => {
    const seen: Record<string, boolean[]> = {};
    for (const status of ['DRAFT', 'LIVE', 'PAUSED', 'CLOSED'] as const) {
      await pg.prisma.spinCampaign.update({ where: { id: 'c2' }, data: { status, startAt: START, endAt: END, closedAt: status === 'CLOSED' ? START : null } });
      const row = await pg.prisma.spinCampaign.findUniqueOrThrow({ where: { id: 'c2' } });
      seen[status] = [];
      for (const when of [new Date(END.getTime() - 1), END, new Date(END.getTime() + 1)]) {
        const [r] = await pg.prisma.$queryRaw<{ stopped: boolean }[]>`SELECT ${spinStoppedSql('c', when)} AS stopped FROM spin_campaigns c WHERE id = 'c2'`;
        expect(r.stopped).toBe(isCampaignStopped(row, when));
        seen[status].push(r.stopped);
      }
    }
    expect(seen).toEqual({ DRAFT: [false, false, false], LIVE: [false, true, true], PAUSED: [false, true, true], CLOSED: [true, true, true] });
    // The real clock, with an end already passed.
    const past = { startAt: new Date(NOW - 2 * HOUR), endAt: START, closedAt: null };
    for (const [status, stopped] of [['DRAFT', false], ['LIVE', true]] as const) {
      await pg.prisma.spinCampaign.update({ where: { id: 'c2' }, data: { status, ...past } });
      expect(await pg.prisma.$queryRaw`SELECT ${spinStoppedSql('c')} AS stopped FROM spin_campaigns c WHERE id = 'c2'`).toEqual([{ stopped }]);
    }
    await pg.prisma.spinCampaign.update({ where: { id: 'c2' }, data: { status: 'DRAFT', startAt: null, endAt: null } });
  });

  it('refuses an alias that is not a plain identifier', () => {
    expect(() => spinStoppedSql('c"; DROP TABLE x; --')).toThrow();
  });
});

describe('lockSpinRows', () => {
  const c1 = { clientId: 'a', campaignId: 'c1' };
  type Tx = Prisma.TransactionClient;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => pg.prisma.$transaction(fn);

  it('every lock starts in the campaign queue: shared for outlets, exclusive for staff, with a number of its own', async () => {
    const queueOf = (mode: 'SHARE' | 'UPDATE', campaignId = 'c1') =>
      run(async (tx) => {
        await lockSpinRows(tx, { clientId: 'a', campaignId, mode });
        return tx.$queryRaw`SELECT mode, classid::text = (hashtext('spin_campaign_queue')::bigint & 4294967295)::text AS wheel, objsubid::int AS form FROM pg_locks WHERE locktype = 'advisory'`;
      });
    expect(await queueOf('SHARE')).toEqual([{ mode: 'ShareLock', wheel: true, form: 2 }]);
    expect(await queueOf('UPDATE')).toEqual([{ mode: 'ExclusiveLock', wheel: true, form: 2 }]);
    // Every two-number advisory lock in the code uses another first number.
    const src = join(__dirname, '..', '..');
    const first = (readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && !f.endsWith('spec.ts'))
      .flatMap((f) => [...readFileSync(join(src, f), 'utf8').matchAll(/\(\s*hashtext\('([^']+)'\)\s*,/g)].map((m) => m[1]));
    const names = [...new Set(first)];
    expect(names).toContain('spin_campaign_queue');
    expect(names.length).toBeGreaterThan(1);
    const rows = await pg.prisma.$queryRaw<{ n: number }[]>`SELECT count(DISTINCT hashtext(x))::int AS n FROM unnest(${names}::text[]) x`;
    expect(rows).toEqual([{ n: names.length }]);
  });

  it('a spin: queue → campaign FOR SHARE → entry → its rule → the tier gifts by id → win, then the clock on its own', async () => {
    const seen: string[] = [];
    const got = await run((tx) => {
      const spy = {
        $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
          seen.push(Prisma.sql(strings, ...(values as string[])).sql.replace(/\s+/g, ' ').trim());
          return tx.$queryRaw(strings, ...values);
        },
      } as unknown as Tx;
      return lockSpinRows(spy, { ...c1, mode: 'SHARE', entryId: 'e1', rules: 'ENTRY', prizes: 'TIER' });
    });
    expect(seen.shift()).toContain('pg_advisory_xact_lock_shared(');
    expect(seen.map((s) => /FROM (spin_\w+) .*(FOR (?:SHARE|UPDATE))$/.exec(s)?.slice(1).join(' ') ?? s)).toEqual([
      'spin_campaigns FOR SHARE',
      'spin_entries FOR UPDATE',
      'spin_rules FOR UPDATE',
      'spin_prizes FOR UPDATE',
      'spin_wins FOR UPDATE',
      'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms',
    ]);
    expect(seen[3]).toContain('ORDER BY id');
    expect(got.campaign.endAt).toEqual(END); // timestamps come back as the same instant
    expect(got.entry!.id).toBe('e1');
    expect(got.rules.map((r) => r.id)).toEqual(['r1']);
    expect(got.prizes.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(got.prizes[1].valuePaise).toBe(9_007_199_254_740_993n);
    expect(got.win!.claimStatus).toBe('WON');
    expect(Math.abs(got.now.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('the clock moves on inside one transaction (it is not the transaction start)', async () => {
    const [a, b] = await run(async (tx) => {
      const first = await lockSpinRows(tx, { ...c1, mode: 'UPDATE' });
      await tx.$queryRaw`SELECT pg_sleep(0.05)::text`;
      return [first.now, (await lockSpinRows(tx, { ...c1, mode: 'UPDATE' })).now];
    });
    expect(b.getTime()).toBeGreaterThan(a.getTime());
  });

  it('one claim: finds the tier from the win; an entry without a win gives null', async () => {
    const byWin = await run((tx) => lockSpinRows(tx, { ...c1, mode: 'SHARE', winId: 'w1', prizes: 'TIER' }));
    expect([byWin.win!.id, byWin.entry, byWin.prizes.length]).toEqual(['w1', null, 2]);
    const noWin = await run((tx) => lockSpinRows(tx, { ...c1, mode: 'SHARE', entryId: 'e2' }));
    expect([noWin.win, noWin.rules, noWin.prizes]).toEqual([null, [], []]);
    const all = await run((tx) => lockSpinRows(tx, { ...c1, mode: 'UPDATE', rules: 'ALL', prizes: 'ALL' }));
    expect([all.rules.length, all.prizes.length]).toEqual([3, 3]);
  });

  it("another client's or campaign's rows are not found", async () => {
    const attempts = [
      { clientId: 'b', campaignId: 'c1', mode: 'SHARE' as const },
      { clientId: 'b', campaignId: 'c2', mode: 'SHARE' as const, entryId: 'e1' },
      { clientId: 'b', campaignId: 'c2', mode: 'SHARE' as const, winId: 'w1' },
      { clientId: 'b', campaignId: 'c2', mode: 'SHARE' as const, winId: 'w1', prizes: 'TIER' as const },
      { ...c1, mode: 'SHARE' as const, entryId: 'e2', winId: 'w1' },
    ];
    for (const req of attempts) await expect(run((tx) => lockSpinRows(tx, req))).rejects.toThrow(SpinLockTargetMissingError);
  });

  it('counts winners who have not chosen, and none once stopped', async () => {
    const count = (now: Date, tierId?: string) => run((tx) => countUnchosenByTier(tx, { ...c1, now, tierId }));
    expect(await count(new Date())).toEqual(new Map([['t1', 1]]));
    expect(await count(new Date(), 't2')).toEqual(new Map());
    expect(await count(END)).toEqual(new Map());
  });
});

describe('withSpinTx with real Prisma errors', () => {
  /** Postgres raises `code` itself, so Prisma and its driver build the error exactly as they would for a real conflict. */
  const raiseRaw = (code: string) => `DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '${code}'; END $$`;

  beforeAll(async () => {
    await sql(`CREATE FUNCTION spin_test_raise() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = NEW.name; END $$`);
    await sql(`CREATE TRIGGER spin_test_raise BEFORE UPDATE ON spin_tiers FOR EACH ROW EXECUTE FUNCTION spin_test_raise()`);
  });
  afterAll(async () => {
    await sql(`DROP FUNCTION spin_test_raise() CASCADE`);
  });

  it.each([
    ['40P01', true],
    ['40001', true],
    ['55P03', true],
    ['57014', false],
    ['23514', false],
  ])('%s from a raw query and from a model call: retried = %s', async (code, retried) => {
    const calls: Array<(tx: Prisma.TransactionClient) => Promise<unknown>> = [
      (tx) => tx.$executeRawUnsafe(raiseRaw(code)),
      (tx) => tx.$queryRawUnsafe(raiseRaw(code)),
      (tx) => tx.spinTier.update({ where: { id: 't1' }, data: { name: code } }),
    ];
    for (const fail of calls) {
      const error = await pg.prisma.$transaction(fail).catch((e: unknown) => e);
      expect(isSpinLockConflict(error)).toBe(retried);
      let runs = 0;
      const result = withSpinTx(pg.prisma, async (tx) => {
        runs++;
        await tx.spinCampaign.update({ where: { id: 'c2' }, data: { name: `run ${runs}` } });
        if (runs === 1) await fail(tx);
        return runs;
      });
      if (retried) await expect(result).resolves.toBe(2);
      else await expect(result).rejects.toThrow();
      expect(runs).toBe(retried ? 2 : 1);
    }
  });

  it('a failed run leaves nothing behind, and the level is READ COMMITTED even if the default is not', async () => {
    await sql(`UPDATE spin_campaigns SET name = 'Two' WHERE id = 'c2'`);
    await sql(`SET default_transaction_isolation = 'repeatable read'`);
    try {
      let runs = 0;
      const level = await withSpinTx(pg.prisma, async (tx) => {
        const { name } = await tx.spinCampaign.findUniqueOrThrow({ where: { id: 'c2' } });
        await tx.spinCampaign.update({ where: { id: 'c2' }, data: { name: `${name}+` } });
        if (++runs === 1) await tx.$executeRawUnsafe(raiseRaw('40P01'));
        const [r] = await tx.$queryRaw<{ level: string }[]>`SELECT current_setting('transaction_isolation') AS level`;
        return r.level;
      });
      expect([runs, level]).toEqual([2, 'read committed']);
      expect((await pg.prisma.spinCampaign.findUniqueOrThrow({ where: { id: 'c2' } })).name).toBe('Two+');
    } finally {
      await sql(`SET default_transaction_isolation = 'read committed'`);
    }
  });
});
