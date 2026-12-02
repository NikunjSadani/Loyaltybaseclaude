/**
 * Migration 20261129100000_visibility_guide — run for real on PGlite (WASM Postgres).
 * Proves: the three tables + indexes are created, defaults hold, the unique keys bite, and a second run is a
 * no-op (IF NOT EXISTS — a lock-timeout failure can simply be resolved and re-run). No existing table is touched.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startPgliteTestDb, type PgliteTestDb } from '../common/testing/pglite-testkit-spec';

const MIGRATION = readFileSync(
  join(__dirname, '..', '..', 'prisma', 'migrations', '20261129100000_visibility_guide', 'migration.sql'),
  'utf8',
);

describe('migration 20261129100000_visibility_guide (real Postgres)', () => {
  let db: PgliteTestDb;

  beforeAll(async () => {
    db = startPgliteTestDb();
    await db.exec(MIGRATION);
  }, 180_000); // embedded DB start can exceed 60 s under the full pre-push suite on the dev laptop (2026-12-01)

  afterAll(async () => {
    await db?.close();
  }, 60_000);

  it('is additive only: no ALTER / DROP / FK, and uses the plain lock_timeout pattern', () => {
    expect(MIGRATION).not.toMatch(/\bALTER\s+TABLE\b|\bDROP\b|\bREFERENCES\b|SET LOCAL/i);
    expect(MIGRATION).toMatch(/^SET lock_timeout = '5s';$/m);
    expect(MIGRATION).toMatch(/^RESET lock_timeout;$/m);
  });

  it('creates the three tables and their indexes', async () => {
    const tables = await db.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.tables WHERE table_name LIKE 'visibility_guide%' ORDER BY 1`,
    );
    expect(tables.map((r) => r.t)).toEqual(['visibility_guide_campaigns', 'visibility_guide_versions', 'visibility_guides']);
    const idx = await db.query<{ i: string }>(
      `SELECT indexname AS i FROM pg_indexes WHERE tablename LIKE 'visibility_guide%' ORDER BY 1`,
    );
    expect(idx.map((r) => r.i)).toEqual([
      'visibility_guide_campaigns_clientId_startMonth_idx',
      'visibility_guide_campaigns_pkey',
      'visibility_guide_versions_clientId_validFromMonth_key',
      'visibility_guide_versions_pkey',
      'visibility_guides_clientId_key',
      'visibility_guides_pkey',
    ]);
  });

  it('defaults: guide disabled; campaign filters/images empty JSON', async () => {
    await db.exec(`INSERT INTO "visibility_guides" ("id","clientId","updatedAt") VALUES ('g1','bajaj',now())`);
    await db.exec(
      `INSERT INTO "visibility_guide_campaigns" ("id","clientId","name","brandLabel","startMonth","endMonth","updatedAt")
       VALUES ('c1','bajaj','Festive','Festive','2026-12','2027-01',now())`,
    );
    const [g] = await db.query<{ enabled: boolean }>(`SELECT "enabled" FROM "visibility_guides" WHERE "id"='g1'`);
    expect(g.enabled).toBe(false);
    const [c] = await db.query<{ s: string; p: string; i: string; a: string | null }>(
      `SELECT "states"::text AS s, "subPrograms"::text AS p, "images"::text AS i, "archivedAt" AS a
         FROM "visibility_guide_campaigns" WHERE "id"='c1'`,
    );
    expect(c).toEqual({ s: '[]', p: '[]', i: '{}', a: null });
  });

  it('unique keys: one guide per client, one version per (client, validFromMonth)', async () => {
    await expect(
      db.exec(`INSERT INTO "visibility_guides" ("id","clientId","updatedAt") VALUES ('g2','bajaj',now())`),
    ).rejects.toThrow();
    await db.exec(
      `INSERT INTO "visibility_guide_versions" ("id","clientId","validFromMonth","grid","updatedAt")
       VALUES ('v1','bajaj','2026-12','{}',now()), ('v2','deoleo','2026-12','{}',now())`,
    );
    await expect(
      db.exec(
        `INSERT INTO "visibility_guide_versions" ("id","clientId","validFromMonth","grid","updatedAt")
         VALUES ('v3','bajaj','2026-12','{}',now())`,
      ),
    ).rejects.toThrow();
  });

  it('a second run is a no-op and keeps the rows', async () => {
    await db.exec(MIGRATION);
    const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM "visibility_guide_versions"`);
    expect(n).toBe(2);
  });
});
