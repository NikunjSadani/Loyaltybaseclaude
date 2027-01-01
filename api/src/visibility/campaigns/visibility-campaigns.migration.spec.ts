/**
 * Visibility campaigns migrations (Phase 1) on an in-memory Postgres (PGlite) with the REAL Prisma client.
 * The Prisma-DDL versions of the new tables / columns are dropped and re-created by the REAL migration SQL, then the
 * shape is compared with what Prisma itself generates — so `migrate deploy` builds exactly the schema the client
 * expects. Also proves: the migrations are additive (no DROP, no change to an existing column), the partial unique
 * index on active memberships bites, existing rows keep NULL in the new columns, and the enum value exists.
 *
 * Run: npx jest src/visibility/campaigns/visibility-campaigns.migration.spec.ts
 */
import { migrationSql, startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';

const ENUM = '20261231100000_visibility_review_action_on_hold';
const CAMPAIGNS = '20261231100100_visibility_campaigns';
const CAPTURE_COLS = '20261231100200_visibility_capture_campaign_columns';
const GRANTS = '20261231100300_visibility_auditor_grants';
// Phase 2 (Lane B): the per-campaign photo form tables.
const FORMS = '20261231100400_visibility_campaign_forms';
// Audit fix S4 (2027-01-01): the early-ended membership marker.
const ENDED_EARLY = '20270101100000_visibility_campaign_outlet_ended_early';
const ALL = [ENUM, CAMPAIGNS, CAPTURE_COLS, GRANTS, FORMS, ENDED_EARLY];

const NEW_TABLES = [
  'visibility_campaigns',
  'visibility_campaign_outlets',
  'visibility_campaign_events',
  'visibility_auditor_grants',
  'visibility_campaign_forms',
  'visibility_campaign_form_versions',
  'visibility_campaign_outlet_previews',
];
const NEW_COLUMNS: Array<[string, string]> = [
  ['visibility_captures', 'campaignId'],
  ['visibility_captures', 'holdAt'],
  ['visibility_captures', 'holdByUserId'],
  ['visibility_captures', 'holdReason'],
  ['visibility_capture_submissions', 'campaignId'],
  ['visibility_review_events', 'actorRole'],
];
const ACTIVE_KEY = 'visibility_campaign_outlets_active_key';

let pg: PglitePrisma;
const sql = (text: string) => pg.pool.query(text);
const tableList = NEW_TABLES.map((t) => `'${t}'`).join(',');
const colPairs = NEW_COLUMNS.map(([t, c]) => `('${t}','${c}')`).join(',');

/** Columns / indexes / constraints of everything Phase 1 adds, as comparable lines. */
async function shape(): Promise<string[]> {
  const { rows } = await sql(`
    SELECT 'col ' || table_name || '.' || column_name || ' ' || udt_name || ' ' || is_nullable || ' ' || COALESCE(column_default, '') || ' ' || COALESCE(datetime_precision::text, '') AS s
      FROM information_schema.columns
     WHERE table_name IN (${tableList}) OR (table_name, column_name) IN (${colPairs})
    UNION ALL SELECT 'idx ' || indexdef FROM pg_indexes
     WHERE tablename IN (${tableList}) OR indexname = 'visibility_captures_clientId_campaignId_idx'
    UNION ALL SELECT 'con ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint
     WHERE conrelid::regclass::text IN (${tableList}) AND contype IN ('p', 'f', 'c', 'u')
    ORDER BY 1`);
  return rows.map((r: { s: string }) => r.s);
}

let prismaShape: string[] = [];

beforeAll(async () => {
  pg = await startPglitePrisma();
  prismaShape = await shape();
  await sql(`DROP TABLE ${NEW_TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`);
  await sql(`DROP INDEX "visibility_captures_clientId_campaignId_idx"`);
  for (const [t, c] of NEW_COLUMNS) await sql(`ALTER TABLE "${t}" DROP COLUMN "${c}"`);
  // An existing row BEFORE the column migration (it must keep NULL in the new column).
  await sql(`INSERT INTO "visibility_review_events" ("id","clientId","captureId","outletId","windowKey","version","action")
             VALUES ('ev-old','t1','cap-x','o-x','2026-12-P1',1,'SUBMITTED')`);
  await sql(migrationSql(ENUM));
  await sql(migrationSql(CAMPAIGNS));
  await sql(migrationSql(CAPTURE_COLS));
  await sql(migrationSql(GRANTS));
  await sql(migrationSql(FORMS));
  await sql(migrationSql(ENDED_EARLY));
}, 240_000);

afterAll(async () => {
  await pg?.close();
}, 60_000);

describe('visibility campaigns migrations', () => {
  it('build exactly the shape Prisma expects (plus only the documented partial unique index)', async () => {
    const after = await shape();
    const extra = after.filter((l) => !prismaShape.includes(l));
    const missing = prismaShape.filter((l) => !after.includes(l));
    expect(missing).toEqual([]);
    expect(extra).toHaveLength(1);
    expect(extra[0]).toContain(ACTIVE_KEY);
    expect(extra[0]).toContain('WHERE ("removedAt" IS NULL)');
  });

  it('S8: are RETRY-SAFE — running every migration file a second time succeeds and changes nothing', async () => {
    const before = await shape();
    for (const m of ALL) await sql(migrationSql(m));
    expect(await shape()).toEqual(before);
  });

  it('S4: the early-ended marker columns are nullable with no default (metadata-only)', () => {
    const body = migrationSql(ENDED_EARLY).replace(/^--.*$/gm, '');
    expect(body).toMatch(/ADD COLUMN IF NOT EXISTS "endedEarlyAt" TIMESTAMP\(3\)/);
    expect(body).not.toMatch(/NOT NULL|DEFAULT/i);
  });

  it('are additive: no DROP, no ALTER COLUMN, no default / NOT NULL on an added column of an existing table', () => {
    for (const m of ALL) {
      const body = migrationSql(m).replace(/^--.*$/gm, '');
      // (FK clauses "ON DELETE CASCADE ON UPDATE CASCADE" are not data changes.)
      const stripped = body.replace(/ON (DELETE|UPDATE) (CASCADE|RESTRICT|SET NULL)/gi, '');
      expect(stripped).not.toMatch(/\bDROP\b|\bALTER\s+COLUMN\b|\bRENAME\b|\bUPDATE\b|\bDELETE\b/i);
    }
    const cols = migrationSql(CAPTURE_COLS).replace(/^--.*$/gm, '');
    expect(cols).not.toMatch(/NOT NULL|DEFAULT/i);
    // Enum value in its OWN migration (ADD VALUE cannot be used in the same transaction).
    expect(migrationSql(ENUM).replace(/^--.*$/gm, '').trim()).toBe(
      `ALTER TYPE "VisibilityReviewAction" ADD VALUE IF NOT EXISTS 'CAPTURE_ON_HOLD';`,
    );
  });

  it('existing rows keep NULL in the new columns; the new enum value is usable', async () => {
    const { rows } = await sql(`SELECT "actorRole" FROM "visibility_review_events" WHERE id = 'ev-old'`);
    expect(rows).toEqual([{ actorRole: null }]);
    await sql(`INSERT INTO "visibility_review_events" ("id","clientId","captureId","outletId","windowKey","version","action","actorRole")
               VALUES ('ev-hold','t1','cap-x','o-x','2026-12-P1',1,'CAPTURE_ON_HOLD','MIS_USER')`);
    const ev = await pg.prisma.visibilityReviewEvent.findUnique({ where: { id: 'ev-hold' } });
    expect(ev).toMatchObject({ action: 'CAPTURE_ON_HOLD', actorRole: 'MIS_USER' });
  });

  it('partial unique: one ACTIVE membership per (campaign, outlet); removed rows are history and may repeat', async () => {
    const p = pg.prisma;
    const { id: typeId } = await p.outletType.create({ data: { code: 'SSS', name: 'SSS' }, select: { id: true } });
    await p.outlet.create({
      data: { id: 'o2', clientId: 't1', outletCode: 'D2', name: 'Outlet two', outletTypeId: typeId, city: 'Pune', state: 'Maharashtra' },
    });
    await p.visibilityCampaign.create({
      data: { id: 'vc1', clientId: 't1', name: 'Summer', startMonth: '2027-01', endMonth: '2027-03', createdById: 'u1', createdByRole: 'CLIENT_ADMIN' },
    });
    const m = { clientId: 't1', campaignId: 'vc1', outletId: 'o2', outletCode: 'D2', fromMonth: '2027-01', toMonth: '2027-03', addedById: 'u1' };
    await p.visibilityCampaignOutlet.create({ data: { id: 'm1', ...m } });
    await expect(p.visibilityCampaignOutlet.create({ data: { id: 'm2', ...m } })).rejects.toThrow();
    await p.visibilityCampaignOutlet.update({ where: { id: 'm1' }, data: { removedAt: new Date(), removedById: 'u1' } });
    await p.visibilityCampaignOutlet.create({ data: { id: 'm3', ...m } });
    await p.visibilityCampaignOutlet.update({ where: { id: 'm3' }, data: { removedAt: new Date(), removedById: 'u1' } });
    await p.visibilityCampaignOutlet.create({ data: { id: 'm4', ...m } });
    expect(await p.visibilityCampaignOutlet.count({ where: { campaignId: 'vc1' } })).toBe(3);
    const camp = await p.visibilityCampaign.findUnique({ where: { id: 'vc1' } });
    expect(camp?.sampleImageKeys).toEqual([]);
    // Deleting the campaign cascades its memberships.
    await p.visibilityCampaign.delete({ where: { id: 'vc1' } });
    expect(await p.visibilityCampaignOutlet.count({ where: { campaignId: 'vc1' } })).toBe(0);
  });

  it('auditor grant: one row per (client, user)', async () => {
    const p = pg.prisma;
    await p.visibilityAuditorGrant.create({ data: { clientId: 't1', userId: 'mis1', grantedById: 'ca1' } });
    await expect(p.visibilityAuditorGrant.create({ data: { clientId: 't1', userId: 'mis1', grantedById: 'ca1' } })).rejects.toThrow();
    await p.visibilityAuditorGrant.create({ data: { clientId: 't2', userId: 'mis1', grantedById: 'ca2' } });
  });

  it('campaign form: one form per campaign, unique (campaign, version), both cascade with the campaign', async () => {
    const p = pg.prisma;
    await p.visibilityCampaign.create({
      data: { id: 'vcf', clientId: 't1', name: 'Forms', startMonth: '2027-01', endMonth: '2027-01', createdById: 'u1', createdByRole: 'CLIENT_ADMIN' },
    });
    await p.visibilityCampaignForm.create({ data: { clientId: 't1', campaignId: 'vcf', draftSchema: { fields: [] }, publishedVersion: 1, copiedFromTenantVersion: 4 } });
    await expect(p.visibilityCampaignForm.create({ data: { clientId: 't1', campaignId: 'vcf' } })).rejects.toThrow();
    await p.visibilityCampaignFormVersion.create({ data: { clientId: 't1', campaignId: 'vcf', version: 1, formSchema: { fields: [] } } });
    await expect(
      p.visibilityCampaignFormVersion.create({ data: { clientId: 't1', campaignId: 'vcf', version: 1, formSchema: {} } }),
    ).rejects.toThrow();
    await p.visibilityCampaign.delete({ where: { id: 'vcf' } });
    expect(await p.visibilityCampaignForm.count({ where: { campaignId: 'vcf' } })).toBe(0);
    expect(await p.visibilityCampaignFormVersion.count({ where: { campaignId: 'vcf' } })).toBe(0);
  });
});
