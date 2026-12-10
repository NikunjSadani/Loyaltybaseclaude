/**
 * Drift guard for the scratch-card schema (SCRATCH-CARD-MODULE-DESIGN.md §2, work package F1).
 * The scratch tables rely on CHECKs + one partial unique index that Prisma cannot model — they live only in the
 * migration SQL, so a squash / `migrate diff` could silently drop them. Also pins the shape of the two shared
 * (owner-approved, platform-wide) migrations: the OtpPurpose value ships ALONE, and the core scratch migration
 * never touches an existing table or type.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const PRISMA_DIR = join(__dirname, '..', '..', 'prisma');
const MIGRATIONS_DIR = join(PRISMA_DIR, 'migrations');
const CORE = '20261130100000_scratch_cards_core';
const OTP = '20261130100100_otp_purpose_scratch_outlet';
const OFF_PORTAL = '20261130100200_offportal_tds_method_pending';
const LAST_BEFORE_SCRATCH = '20261129100000_visibility_guide';

// CRLF-tolerant: a Windows checkout (core.autocrlf) has \r\n; the repo stores LF and CI is Linux.
const readMigration = (name: string): string =>
  readFileSync(join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8').replace(/\r\n/g, '\n');
/** SQL without `--` comments, whitespace collapsed. */
const statementsOf = (sql: string): string[] =>
  sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

describe('scratch cards — migration folders', () => {
  const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  it('the three F1 migrations exist, each with a migration.sql', () => {
    for (const m of [CORE, OTP, OFF_PORTAL]) {
      expect(dirs).toContain(m);
      expect(existsSync(join(MIGRATIONS_DIR, m, 'migration.sql'))).toBe(true);
    }
  });

  it('they apply after the last pre-scratch migration, in order core → OTP value → off-portal', () => {
    const idx = (m: string) => dirs.indexOf(m);
    expect(idx(LAST_BEFORE_SCRATCH)).toBeGreaterThanOrEqual(0);
    expect(idx(CORE)).toBeGreaterThan(idx(LAST_BEFORE_SCRATCH));
    expect(idx(OTP)).toBeGreaterThan(idx(CORE));
    expect(idx(OFF_PORTAL)).toBeGreaterThan(idx(OTP));
  });
});

describe('scratch cards — OtpPurpose SCRATCH_OUTLET migration (D21′, platform-wide)', () => {
  it('contains ONLY the ADD VALUE statement (it cannot share a transaction with its use)', () => {
    expect(statementsOf(readMigration(OTP))).toEqual([
      `ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'SCRATCH_OUTLET'`,
    ]);
  });

  it('the core scratch migration does not touch OtpPurpose', () => {
    expect(statementsOf(readMigration(CORE)).join(' ')).not.toMatch(/OtpPurpose/);
  });

  it('schema.prisma declares the value', () => {
    const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
    const block = schema.slice(schema.indexOf('enum OtpPurpose {'));
    expect(block.slice(0, block.indexOf('}'))).toMatch(/\bSCRATCH_OUTLET\b/);
  });
});

describe('scratch cards — core migration is additive and keeps its migration-only constraints', () => {
  const coreSql = readMigration(CORE);
  const core = coreSql.replace(/\s+/g, ' ');
  const stmts = statementsOf(coreSql);

  it('only creates scratch_* tables / Scratch* types and only alters scratch_* tables (no DROP, no data writes)', () => {
    for (const s of stmts) {
      if (/^(SET|RESET) lock_timeout/.test(s)) continue;
      if (/^CREATE TYPE /.test(s)) expect(s).toMatch(/^CREATE TYPE "Scratch\w+" AS ENUM/);
      else if (/^CREATE TABLE /.test(s)) expect(s).toMatch(/^CREATE TABLE "scratch_\w+"/);
      else if (/^CREATE (UNIQUE )?INDEX /.test(s)) expect(s).toMatch(/ ON "scratch_\w+"/);
      else if (/^ALTER TABLE /.test(s)) expect(s).toMatch(/^ALTER TABLE "scratch_\w+" ADD CONSTRAINT/);
      else throw new Error(`unexpected statement in ${CORE}: ${s.slice(0, 120)}`);
    }
    // DROP / UPDATE / DELETE / INSERT statements would hit the `unexpected statement` throw above. FK clauses
    // ("ON DELETE RESTRICT ON UPDATE CASCADE") are part of ALTER TABLE … ADD CONSTRAINT and are fine.
    expect(stmts.some((s) => /^(DROP|UPDATE|DELETE|INSERT|TRUNCATE)\b/i.test(s))).toBe(false);
  });

  it('every FK points at a scratch table or at users / sales_users only', () => {
    const refs = [...core.matchAll(/REFERENCES "(\w+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const r of refs) expect(r === 'users' || r === 'sales_users' || r.startsWith('scratch_')).toBe(true);
  });

  const MIGRATION_ONLY: Array<[string, string]> = [
    ['scratch_clubs_cap_per_outlet_range', 'CHECK ("capPerOutlet" BETWEEN 1 AND 6)'],
    ['scratch_bands_cards_positive', 'CHECK ("cards" >= 1)'],
    ['scratch_denominations_amount_positive', 'CHECK ("amountPaise" > 0)'],
    ['scratch_denominations_drawn_range', 'CHECK ("drawnCount" BETWEEN 0 AND "totalCount")'],
    ['scratch_zone_draws_count_nonneg', 'CHECK ("count" >= 0)'],
    ['scratch_cards_held_has_holder', `CHECK ("status" <> 'HELD' OR "holderSalesUserId" IS NOT NULL)`],
    [
      'scratch_cards_issued_complete',
      `CHECK ("status" <> 'ISSUED' OR ("redemptionId" IS NOT NULL AND "amountPaise" IS NOT NULL AND "slot" IS NOT NULL))`,
    ],
    ['scratch_cards_approval_only_issued', `CHECK ("status" = 'ISSUED' OR "approvalStatus" IS NULL)`],
    ['scratch_cards_payout_needs_approval', `CHECK ("payoutStatus" = 'NONE' OR "approvalStatus" = 'APPROVED')`],
    ['scratch_outlets_cards_issued_nonneg', 'CHECK ("cardsIssued" >= 0)'],
    ['scratch_redemptions_card_count_range', 'CHECK ("cardCount" BETWEEN 1 AND 6)'],
  ];

  it.each(MIGRATION_ONLY)('CHECK %s is in place', (name, check) => {
    expect(core).toContain(`ADD CONSTRAINT "${name}" ${check}`);
  });

  it('a card is in at most ONE export with an open outcome (partial unique, B2)', () => {
    expect(core).toContain(
      'CREATE UNIQUE INDEX "scratch_payout_export_cards_one_open" ON "scratch_payout_export_cards" ("cardId") WHERE "outcome" IS NULL',
    );
  });

  it('the case-insensitive outlet key, mobile binding, UPI and card-number uniques exist', () => {
    expect(core).toContain('CREATE UNIQUE INDEX "scratch_outlets_campaignId_outletCodeKey_key" ON "scratch_outlets"("campaignId", "outletCodeKey")');
    expect(core).toContain('CREATE UNIQUE INDEX "scratch_outlets_campaignId_boundMobile_key" ON "scratch_outlets"("campaignId", "boundMobile")');
    expect(core).toContain('CREATE UNIQUE INDEX "scratch_outlets_campaignId_upiKey_key" ON "scratch_outlets"("campaignId", "upiKey")');
    expect(core).toContain('CREATE UNIQUE INDEX "scratch_cards_clientId_cardNumber_key" ON "scratch_cards"("clientId", "cardNumber")');
    expect(core).toContain('CREATE UNIQUE INDEX "scratch_cards_offPortalPaymentId_key" ON "scratch_cards"("offPortalPaymentId")');
    expect(core).toContain('CREATE UNIQUE INDEX "scratch_redemptions_otpCodeId_key" ON "scratch_redemptions"("otpCodeId")');
    expect(core).toContain(
      'CREATE UNIQUE INDEX "scratch_redemptions_campaignId_redeemedByUserId_idempotency_key" ON "scratch_redemptions"("campaignId", "redeemedByUserId", "idempotencyKey")',
    );
  });

  it('schema.prisma documents every migration-only constraint (so a reader knows they exist)', () => {
    const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
    for (const [name] of MIGRATION_ONLY) expect(schema).toContain(name);
    expect(schema).toContain('scratch_payout_export_cards_one_open');
  });
});

describe('scratch cards — request-key migration (lost-reply fixes, 2026-12-04) is additive', () => {
  const REQUEST_KEYS = '20261204100000_scratch_request_keys';
  const stmts = statementsOf(readMigration(REQUEST_KEYS));

  it('only adds two nullable columns and two unique indexes on scratch tables (no DROP, no data writes)', () => {
    expect(stmts).toEqual([
      `SET lock_timeout = '5s'`,
      `ALTER TABLE "scratch_cards" ADD COLUMN IF NOT EXISTS "revealKey" TEXT`,
      `ALTER TABLE "scratch_stock_batches" ADD COLUMN IF NOT EXISTS "requestKey" TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "scratch_cards_redemptionId_revealKey_key" ON "scratch_cards"("redemptionId", "revealKey")`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "scratch_stock_batches_campaignId_requestKey_key" ON "scratch_stock_batches"("campaignId", "requestKey")`,
    ]);
  });

  it('schema.prisma declares the same columns + uniques (so a generated migration never drops them)', () => {
    const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
    const model = (name: string) => {
      const from = schema.indexOf(`model ${name} {`);
      return schema.slice(from, schema.indexOf('\n}', from));
    };
    expect(model('ScratchCard')).toMatch(/^\s+revealKey\s+String\?$/m);
    expect(model('ScratchCard')).toContain('@@unique([redemptionId, revealKey])');
    expect(model('ScratchStockBatch')).toMatch(/^\s+requestKey\s+String\?$/m);
    expect(model('ScratchStockBatch')).toContain('@@unique([campaignId, requestKey])');
  });
});

describe('scratch cards — approver-grants migration (MIS user + approve right, 2026-12-07) is additive', () => {
  const GRANTS = '20261207100000_scratch_approver_grants';
  const stmts = statementsOf(readMigration(GRANTS));

  it('only creates the scratch_approver_grants table + its indexes (no other table touched, no DROP, no data writes)', () => {
    expect(stmts[0]).toBe(`SET lock_timeout = '5s'`);
    expect(stmts[1]).toMatch(/^CREATE TABLE IF NOT EXISTS "scratch_approver_grants" \(/);
    expect(stmts.slice(2)).toEqual([
      `CREATE UNIQUE INDEX IF NOT EXISTS "scratch_approver_grants_clientId_userId_key" ON "scratch_approver_grants"("clientId", "userId")`,
      `CREATE INDEX IF NOT EXISTS "scratch_approver_grants_userId_idx" ON "scratch_approver_grants"("userId")`,
    ]);
  });

  it('schema.prisma declares the same model + unique (so a generated migration never drops it)', () => {
    const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
    const from = schema.indexOf('model ScratchApproverGrant {');
    const model = schema.slice(from, schema.indexOf('\n}', from));
    expect(model).toContain('@@unique([clientId, userId])');
    expect(model).toContain('@@map("scratch_approver_grants")');
    expect(model).toMatch(/^\s+revokedAt\s+DateTime\?$/m);
  });
});

describe('scratch cards — module registration', () => {
  it('ScratchModule is imported by AppModule', () => {
    const app = readFileSync(join(__dirname, '..', 'app.module.ts'), 'utf8');
    expect(app).toMatch(/import \{ ScratchModule \}\s+from '\.\/scratch\/scratch\.module'/);
    expect(app).toMatch(/^\s+ScratchModule,$/m);
  });
});
