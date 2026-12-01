/**
 * Drift guard (audit A9): the off-portal register relies on constraints Prisma cannot model — they live only in the
 * migration. If someone edits the migration / squashes the baseline and drops them, this fails. (A live-DB check after
 * `migrate deploy` is: SELECT indexname FROM pg_indexes WHERE indexname = 'off_portal_payments_one_live_supersede'.)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PRISMA_DIR = join(__dirname, '..', '..', 'prisma');
const allMigrationSql = (): string =>
  readdirSync(join(PRISMA_DIR, 'migrations'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      try {
        return readFileSync(join(PRISMA_DIR, 'migrations', d.name, 'migration.sql'), 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');

describe('off-portal payments — migration-only constraints stay in place', () => {
  const sql = allMigrationSql().replace(/\s+/g, ' ');
  it('one LIVE payment per legacy TDS off-platform row (partial unique index)', () => {
    expect(sql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "off_portal_payments_one_live_supersede" ON "off_portal_payments" ("supersedesOffPlatformEntryId") WHERE "supersedesOffPlatformEntryId" IS NOT NULL AND "voidedAt" IS NULL',
    );
  });
  it('amount is always positive (CHECK)', () => {
    expect(sql).toContain('CONSTRAINT "off_portal_payments_amount_positive" CHECK ("amountPaise" > 0)');
  });
  it('the schema documents both (so a reader of schema.prisma knows they exist)', () => {
    const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
    expect(schema).toContain('off_portal_payments_one_live_supersede');
    expect(schema).toContain('off_portal_payments_amount_positive');
  });
});

/**
 * B1 ⚠️ (owner-approved, SCRATCH-CARD-MODULE-DESIGN.md §2.1 / §6A.4): tdsMethodology NULL = "TDS method pending",
 * allowed ONLY on 194R INCENTIVE CASH rows (scratch prizes). The CHECK keeps every other row — i.e. everything the
 * register's own upload writes for Deoleo / Bajaj — non-null.
 */
describe('off-portal payments — "TDS method pending" (nullable tdsMethodology, scoped CHECK)', () => {
  const MIGRATION = '20261130100200_offportal_tds_method_pending';
  // CRLF-tolerant: a Windows checkout (core.autocrlf) has \r\n, and `.` never matches \r, so the comment strip
  // below would silently fail there (the repo stores LF; CI is Linux).
  const raw = readFileSync(join(PRISMA_DIR, 'migrations', MIGRATION, 'migration.sql'), 'utf8').replace(/\r\n/g, '\n');
  const stmts = raw
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s && !/^(SET|RESET) lock_timeout/.test(s));

  it('drops NOT NULL and adds the scope CHECK — and nothing else (no data rewritten)', () => {
    expect(stmts).toEqual([
      'ALTER TABLE "off_portal_payments" ALTER COLUMN "tdsMethodology" DROP NOT NULL',
      `ALTER TABLE "off_portal_payments" ADD CONSTRAINT "off_portal_payments_method_pending_scope" CHECK ("tdsMethodology" IS NOT NULL OR ("tdsSection" = 'SEC_194R' AND "payoutStream" = 'INCENTIVE' AND "paymentMode" = 'CASH'))`,
    ]);
  });

  it('the CHECK is present in the migration history', () => {
    expect(allMigrationSql().replace(/\s+/g, ' ')).toContain('CONSTRAINT "off_portal_payments_method_pending_scope" CHECK');
  });

  it('schema.prisma models the column as optional and documents the CHECK', () => {
    const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
    const model = schema.slice(schema.indexOf('model OffPortalPayment {'));
    expect(model.slice(0, model.indexOf('\n}'))).toMatch(/^\s+tdsMethodology\s+TdsMethodology\?\s*$/m);
    expect(schema).toContain('off_portal_payments_method_pending_scope');
  });
});
