/**
 * Drift guard for the Spin-the-Wheel schema (SPIN-WHEEL-MODULE-PLAN.md §14.7). Prisma cannot model the CHECKs and partial
 * unique indexes; they live only in the migration SQL, so a squash / `migrate diff` could silently drop them. That they
 * actually reject bad rows is proven in spin.pglite.spec.ts.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PRISMA_DIR = join(__dirname, '..', '..', '..', 'prisma');
const MIGRATIONS_DIR = join(PRISMA_DIR, 'migrations');
const OTP = '20261225100000_otp_purpose_spin_outlet';
const CORE = '20261225100100_spin_wheel_core';
const TERMS = '20261227100000_spin_entry_terms_acceptance';
const LAST_BEFORE_SPIN = '20261223100200_substockist_kyc_policy';

const read = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const statementsOf = (sql: string): string[] =>
  sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

const schema = read(join(PRISMA_DIR, 'schema.prisma'));
const core = statementsOf(read(join(MIGRATIONS_DIR, CORE, 'migration.sql')));

const CHECKS = [
  'spin_campaigns_code_format',
  'spin_campaigns_dates_order',
  'spin_campaigns_live_has_dates',
  'spin_campaigns_closed_consistent',
  'spin_campaigns_tax_recorded',
  'spin_rules_chance_range',
  'spin_rules_winners_range',
  'spin_prizes_value_positive',
  'spin_prizes_stock_range',
  'spin_entries_spins_range',
  'spin_entries_chance_range',
  'spin_entries_mobile_format',
  'spin_entries_cases_nonneg',
  'spin_entries_outlet_key_format',
  'spin_entries_link_needs_id_key',
  'spin_plays_seq_positive',
  'spin_plays_loss_reason',
  'spin_wins_gift_when_chosen',
  'spin_wins_details_when_submitted',
  'spin_wins_pan_format',
  'spin_wins_fulfilment_needs_claim',
  'spin_wins_cancel_has_reason',
  'spin_dispatches_attempt_positive',
  'spin_dispatches_outcome_complete',
  'spin_dispatches_parcel_only_failed',
  'spin_sessions_token_is_hash',
  'spin_rate_limits_count_nonneg',
  'spin_changes_reason_required',
];
const PARTIAL_UNIQUES = [
  `CREATE UNIQUE INDEX "spin_dispatches_one_open" ON "spin_dispatches" ("winId") WHERE "outcome" IS NULL`,
  `CREATE UNIQUE INDEX "spin_plays_one_win_per_entry" ON "spin_plays" ("entryId") WHERE "result" = 'WIN'`,
];

describe('spin wheel — migrations', () => {
  it('run after the last migration before them, OTP value first', () => {
    const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(dirs.indexOf(LAST_BEFORE_SPIN)).toBeGreaterThanOrEqual(0);
    expect(dirs.indexOf(OTP)).toBeGreaterThan(dirs.indexOf(LAST_BEFORE_SPIN));
    expect(dirs.indexOf(CORE)).toBe(dirs.indexOf(OTP) + 1);
    expect(dirs.indexOf(TERMS)).toBeGreaterThan(dirs.indexOf(CORE));
  });

  it('the terms migration only adds three nullable columns to spin_entries', () => {
    expect(statementsOf(read(join(MIGRATIONS_DIR, TERMS, 'migration.sql')))).toEqual([
      `SET lock_timeout = '5s'`,
      'ALTER TABLE "spin_entries" ADD COLUMN "termsAcceptedAt" TIMESTAMP(3), ADD COLUMN "termsHash" TEXT, ADD COLUMN "termsMobile" TEXT',
      'RESET lock_timeout',
    ]);
    const entry = schema.slice(schema.indexOf('model SpinEntry {'));
    expect(entry.slice(0, entry.indexOf('\n}'))).toMatch(/^\s+termsAcceptedAt\s+DateTime\?$\n\s+termsHash\s+String\?$\n\s+termsMobile\s+String\?$/m);
  });

  it('the OtpPurpose value ships ALONE', () => {
    expect(statementsOf(read(join(MIGRATIONS_DIR, OTP, 'migration.sql')))).toEqual([
      `ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'SPIN_OUTLET'`,
    ]);
    const otp = schema.slice(schema.indexOf('enum OtpPurpose {'));
    expect(otp.slice(0, otp.indexOf('\n}'))).toMatch(/^\s+SPIN_OUTLET$/m);
  });

  it('the core migration only creates and constrains spin_* tables and Spin* types', () => {
    expect(core[0]).toBe(`SET lock_timeout = '5s'`);
    expect(core.at(-1)).toBe('RESET lock_timeout');
    for (const s of core.slice(1, -1)) {
      expect(s).toMatch(
        /^(CREATE TYPE "Spin\w+" AS ENUM|CREATE TABLE "spin_\w+"|CREATE (UNIQUE )?INDEX "\w+" ON "spin_\w+"|ALTER TABLE "spin_\w+" ADD CONSTRAINT)/,
      );
    }
  });

  it('links to existing tables only from spin_entries, and never blocks or cascades their deletes', () => {
    const outside = core.filter((s) => /REFERENCES "(?!spin_)/.test(s));
    expect(outside.map((s) => /REFERENCES "(\w+)"/.exec(s)![1]).sort()).toEqual(['channel_partners', 'outlets', 'sales_users']);
    for (const s of outside) {
      expect(s).toMatch(/^ALTER TABLE "spin_entries"/);
      expect(s).toContain('ON DELETE SET NULL');
    }
  });

  it('has exactly the known CHECKs and partial uniques, each documented in schema.prisma', () => {
    const found = core.map((s) => /ADD CONSTRAINT "(\w+)" CHECK/.exec(s)?.[1]).filter(Boolean);
    expect(found).toEqual(CHECKS);
    expect(core.filter((s) => / WHERE /.test(s))).toEqual(PARTIAL_UNIQUES);
    for (const name of [...CHECKS, 'spin_dispatches_one_open', 'spin_plays_one_win_per_entry']) expect(schema).toContain(name);
  });
});

describe('spin wheel — models', () => {
  const models = [...schema.matchAll(/^model (Spin\w+) \{\n([\s\S]*?)^\}/gm)].map(([, name, body]) => ({ name, body }));

  it('there are 13, and every one carries clientId, an index on it and a spin_ table name', () => {
    expect(models).toHaveLength(13);
    for (const { name, body } of models) {
      expect([name, /^\s+clientId\s+String$/m.test(body)]).toEqual([name, true]);
      expect([name, /@@(index|unique)\(\[clientId/.test(body)]).toEqual([name, true]);
      expect([name, /@@map\("spin_\w+"\)/.test(body)]).toEqual([name, true]);
    }
  });

  it('money is BigInt and the session stores only a token hash', () => {
    for (const { body } of models) {
      for (const [, type] of body.matchAll(/^\s+\w*Paise\s+(\w+)/gm)) expect(type).toBe('BigInt');
    }
    const session = models.find((m) => m.name === 'SpinSession')!.body;
    expect([...session.matchAll(/^\s+(\w*[tT]oken\w*)\s/gm)].map((m) => m[1])).toEqual(['tokenHash']);
  });
});
