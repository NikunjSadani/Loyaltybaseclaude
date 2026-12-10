/**
 * Migration 20261209100000_visibility_guide_campaign_replace_slot — run for real on PGlite (WASM Postgres) on top of the
 * original guide migration. Proves (D5a): EXISTING campaign rows become replaceSlot = 1 ("Photo 1" — owner: the live
 * "ADHO Abhyanga Snan" campaign replaces only Photo 1); a row inserted without the column is also 1; an explicit NULL
 * (= any photo) is kept; a second run is a no-op that never resets a deliberate NULL back to 1.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startPgliteTestDb, type PgliteTestDb } from '../common/testing/pglite-testkit-spec';

const dir = (name: string) => join(__dirname, '..', '..', 'prisma', 'migrations', name, 'migration.sql');
const BASE = readFileSync(dir('20261129100000_visibility_guide'), 'utf8');
const MIGRATION = readFileSync(dir('20261209100000_visibility_guide_campaign_replace_slot'), 'utf8');

describe('migration 20261209100000_visibility_guide_campaign_replace_slot (real Postgres)', () => {
  let db: PgliteTestDb;

  beforeAll(async () => {
    db = startPgliteTestDb();
    await db.exec(BASE);
    // A campaign that exists BEFORE the migration (like Bajaj's live "ADHO Abhyanga Snan").
    await db.exec(
      `INSERT INTO "visibility_guide_campaigns" ("id","clientId","name","brandLabel","startMonth","endMonth","updatedAt")
       VALUES ('old1','bajaj','ADHO Abhyanga Snan','ADHO','2026-12','2027-01',now())`,
    );
    await db.exec(MIGRATION);
  }, 180_000);

  afterAll(async () => {
    await db?.close();
  }, 60_000);

  const slotOf = async (id: string) =>
    (await db.query<{ s: number | null }>(`SELECT "replaceSlot" AS s FROM "visibility_guide_campaigns" WHERE "id"='${id}'`))[0].s;

  it('is additive only: one nullable column, no DROP / FK / UPDATE, plain lock_timeout pattern', () => {
    const sql = MIGRATION.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(sql).not.toMatch(/\bDROP\b|\bREFERENCES\b|\bUPDATE\b|SET LOCAL|NOT NULL/i);
    expect(MIGRATION).toMatch(/ADD COLUMN IF NOT EXISTS "replaceSlot" INTEGER DEFAULT 1;/);
    expect(MIGRATION).toMatch(/^SET lock_timeout = '5s';$/m);
    expect(MIGRATION).toMatch(/^RESET lock_timeout;$/m);
  });

  it('existing rows → replaceSlot 1 (Photo 1)', async () => {
    expect(await slotOf('old1')).toBe(1);
  });

  it('a row inserted without the column → 1; an explicit NULL (any photo) or 2 is kept', async () => {
    await db.exec(
      `INSERT INTO "visibility_guide_campaigns" ("id","clientId","name","brandLabel","startMonth","endMonth","updatedAt")
       VALUES ('new1','bajaj','N','N','2027-01','2027-01',now())`,
    );
    await db.exec(
      `INSERT INTO "visibility_guide_campaigns" ("id","clientId","name","brandLabel","startMonth","endMonth","replaceSlot","updatedAt")
       VALUES ('any1','bajaj','A','A','2027-01','2027-01',NULL,now()), ('two1','bajaj','B','B','2027-01','2027-01',2,now())`,
    );
    expect(await slotOf('new1')).toBe(1);
    expect(await slotOf('any1')).toBeNull();
    expect(await slotOf('two1')).toBe(2);
  });

  it('a second run is a no-op: a deliberate NULL stays NULL, values unchanged', async () => {
    await db.exec(MIGRATION);
    expect(await slotOf('any1')).toBeNull();
    expect(await slotOf('old1')).toBe(1);
    expect(await slotOf('two1')).toBe(2);
  });
});
