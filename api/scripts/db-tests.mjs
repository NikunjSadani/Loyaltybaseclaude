#!/usr/bin/env node
/* eslint-disable */
/**
 * Pre-release REAL-POSTGRES test runner (api/test/*.e2e-spec.ts).
 *
 * These are the only real-Postgres proofs of the locking / concurrency on money + auth paths (wallet reversal engine,
 * refresh-token race, OTP claim, sales-import apply, scratch-card module). The per-push suite (`npm test`, rootDir src)
 * never runs them, so run THIS before every prod release:
 *   - CI:    .github/workflows/pre-release-db-tests.yml (a required job of the manual prod deploy, and dispatchable alone)
 *   - local: `npm run test:db` (from api/)   ·   one suite: `npm run test:db -- scratch-draw`
 *
 * DATABASE (never a shared one — DATABASE_URL from your shell / .env is IGNORED and overwritten):
 *   - `WRE_PG_ADMIN_URL=postgresql://user:pw@localhost:5432/postgres` → REAL server mode (the release proof). Must be a
 *     throw-away LOCAL server (the harness refuses non-localhost hosts). Each disposable suite creates + drops its own DB;
 *     for each suite that still reads DATABASE_URL instead (sales-import-apply) this script creates + drops a fresh,
 *     fully migrated `e2e_shared_<ts>` DB.
 *   - unset → PGlite (Postgres-in-WASM from node_modules, in memory, ONE serialised session). Every case that needs
 *     truly parallel connections — races, and service paths that hold a lock transaction on one connection while working
 *     on another (scratch payout / approvals import) — is SKIPPED there WITH ITS REASON PRINTED (serverOnly() in
 *     test/support/disposable-postgres.ts). Good for "does the suite still work"; it is NOT concurrency evidence.
 *
 * Suites run ONE AT A TIME (--maxWorkers=1; laptop limit + PGlite is single-session). A suite that runs ZERO tests is a
 * FAILURE (an env gate silently skipping everything is exactly how these rotted) — except on PGlite when every case is
 * server-only, which is listed with a ⚠️ in the summary. Exit code = 0 only if every suite passed.
 * Opt-in benchmark `scratch-payouts-bench` is excluded (SCRATCH_PAYOUT_BENCH=1 + server mode, run it by hand).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = path.join(API, 'test');
const MIGRATIONS_DIR = path.join(API, 'prisma', 'migrations');
const JEST = path.join(API, 'node_modules', 'jest', 'bin', 'jest.js');
const EXCLUDED = new Set(['scratch-payouts-bench.e2e-spec.ts']); // opt-in benchmark, not a behaviour test
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
/** Per-suite wall-clock cap (DB_TESTS_SUITE_TIMEOUT_MS, default 20 min). */
const SUITE_TIMEOUT_MS = Number(process.env.DB_TESTS_SUITE_TIMEOUT_MS) > 0 ? Number(process.env.DB_TESTS_SUITE_TIMEOUT_MS) : 20 * 60_000;

const filters = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const suites = fs
  .readdirSync(TEST_DIR)
  .filter((f) => f.endsWith('.e2e-spec.ts') && !EXCLUDED.has(f))
  .filter((f) => filters.length === 0 || filters.some((x) => f.includes(x)))
  .sort();
if (suites.length === 0) {
  console.error(`db-tests: no suite matches ${JSON.stringify(filters)}`);
  process.exit(2);
}

const adminUrl = (process.env.WRE_PG_ADMIN_URL ?? '').trim();
const mode = adminUrl ? 'server' : 'pglite';

function migrationFiles() {
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((n) => path.join(MIGRATIONS_DIR, n, 'migration.sql'))
    .filter((f) => fs.existsSync(f));
}

async function applyMigrations(url) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    for (const f of migrationFiles()) {
      try {
        await c.query(fs.readFileSync(f, 'utf8'));
      } catch (e) {
        throw new Error(`migration ${path.basename(path.dirname(f))} failed: ${e.message}`);
      }
    }
  } finally {
    await c.end().catch(() => undefined);
  }
}

/** One throw-away, fully migrated DB for the suites that read DATABASE_URL. Returns { url, dispose }. */
async function startSharedDb() {
  if (mode === 'server') {
    const admin = new URL(adminUrl);
    if (!LOCAL_HOSTS.has(admin.hostname)) throw new Error(`Refusing non-local WRE_PG_ADMIN_URL host "${admin.hostname}"`);
    // pg lets `?host=` / `?hostaddr=` override the host — refuse them, same as assertLocalUrl in disposable-postgres.ts.
    if (admin.searchParams.has('host') || admin.searchParams.has('hostaddr')) {
      throw new Error('Refusing WRE_PG_ADMIN_URL with a ?host= / ?hostaddr= override (must be a local server)');
    }
    const name = `e2e_shared_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const a = new pg.Client({ connectionString: admin.toString() });
    await a.connect();
    await a.query(`CREATE DATABASE "${name}"`);
    await a.end();
    const u = new URL(admin.toString());
    u.pathname = `/${name}`;
    await applyMigrations(u.toString());
    return {
      url: u.toString(),
      async dispose() {
        if (process.env.WRE_PG_KEEP_DB === '1') return;
        const d = new pg.Client({ connectionString: admin.toString() });
        await d.connect();
        await d.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        await d.end();
      },
    };
  }
  // PGlite behind a 127.0.0.1 socket (same child the disposable harness uses). In memory; dies with this script.
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(TEST_DIR, 'support', 'pglite-server.cjs'), String(port)], {
    cwd: API,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error(`PGlite did not start: ${out}`)), 60_000);
    const on = (b) => {
      out += b.toString();
      if (out.includes(`READY ${port}`)) (clearTimeout(t), resolve());
      else if (out.includes('PGLITE_FAILED')) (clearTimeout(t), reject(new Error(out)));
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.on('exit', (code) => (clearTimeout(t), reject(new Error(`PGlite exited ${code}: ${out}`))));
  });
  const url = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`;
  await applyMigrations(url);
  return {
    url,
    async dispose() {
      if (child.exitCode === null) child.kill();
    },
  };
}

function runJest(file, env) {
  const out = path.join(os.tmpdir(), `db-tests-${process.pid}-${file.replace(/\W/g, '_')}.json`);
  return new Promise((resolve) => {
    const p = spawn(
      process.execPath,
      [JEST, '--config', './test/jest-e2e.json', `test/${file}`, '--maxWorkers=1', '--no-coverage', '--forceExit', '--json', `--outputFile=${out}`],
      { cwd: API, env, stdio: 'inherit' },
    );
    // A hung suite (e.g. a PGlite single-connection deadlock) must not eat the whole run: kill it and count it FAILED.
    const killer = setTimeout(() => {
      console.error(`\ndb-tests: ${file} exceeded ${SUITE_TIMEOUT_MS / 60_000} min — killed (counted as FAILED)`);
      p.kill();
    }, SUITE_TIMEOUT_MS);
    p.on('exit', (code) => {
      clearTimeout(killer);
      let r = { numPassedTests: 0, numFailedTests: 0, numPendingTests: 0 };
      try {
        r = JSON.parse(fs.readFileSync(out, 'utf8'));
        fs.rmSync(out, { force: true });
      } catch {
        /* jest crashed before writing results → counted as a failure below */
      }
      resolve({ code: code ?? 1, passed: r.numPassedTests, failed: r.numFailedTests, skipped: r.numPendingTests + (r.numTodoTests ?? 0) });
    });
  });
}

(async () => {
  if (mode === 'pglite') {
    console.log(
      '\n⚠️  db-tests: WRE_PG_ADMIN_URL is not set → PGlite mode (SERIALISED). Every real-concurrency case is SKIPPED.\n' +
        '    This proves the suites still work; it is NOT the concurrency proof. The pre-release CI workflow runs server mode.\n',
    );
  }
  const baseEnv = {
    ...process.env,
    NODE_ENV: 'test',
    JWT_SECRET: process.env.JWT_SECRET || 'db-tests-secret',
    // NEVER the caller's DATABASE_URL: blanked here; a suite that needs one gets its own throw-away DB below.
    DATABASE_URL: '',
    OTP_CLAIM_E2E: '1',
    SALES_IMPORT_E2E: '1',
    ...(mode === 'pglite' ? { WRE_PG_EMBEDDED: 'pglite' } : {}),
  };
  const results = [];
  for (const f of suites) {
    console.log(`\n══ ${f} [${mode}] ══`);
    // Suites on the disposable harness make their own DB; the others read DATABASE_URL → a fresh migrated one EACH
    // (one suite's leftovers or a crashed PGlite can never leak into the next).
    const needsSharedDb = !fs.readFileSync(path.join(TEST_DIR, f), 'utf8').includes('startDisposableDb');
    let shared = null;
    let r;
    try {
      shared = needsSharedDb ? await startSharedDb() : null;
      r = await runJest(f, shared ? { ...baseEnv, DATABASE_URL: shared.url } : baseEnv);
    } catch (e) {
      console.error(`db-tests: could not prepare a database for ${f}: ${e.message}`);
      r = { code: 1, passed: 0, failed: 0, skipped: 0 };
    } finally {
      if (shared) await shared.dispose().catch((e) => console.error(`db-tests: DB cleanup failed: ${e.message}`));
    }
    // Zero tests run = FAILED (an env gate silently skipping a whole suite is how these rotted) — except on PGlite, where
    // a suite whose every case is server-only legitimately skips them all (each skip prints its reason); flagged loudly.
    const allServerOnlyOnPglite = mode === 'pglite' && r.code === 0 && r.failed === 0 && r.passed === 0 && r.skipped > 0;
    // On a REAL server nothing may skip: every serverOnly() case registers there, so a skip means a new env gate.
    const serverSkip = mode === 'server' && r.skipped > 0;
    const ok = r.code === 0 && r.failed === 0 && !serverSkip && (r.passed > 0 || allServerOnlyOnPglite);
    const why = !ok
      ? r.code !== 0 ? `exit ${r.code}` : serverSkip ? `${r.skipped} test(s) skipped on a real server` : 'ran 0 tests (an env gate skipped everything)'
      : allServerOnlyOnPglite ? '⚠️ every case is server-only — NOT exercised on PGlite' : '';
    results.push({ f, ...r, ok, why });
  }
  console.log(`\n── db-tests summary [${mode}] ──`);
  for (const r of results) {
    console.log(`${r.ok ? '✅' : '❌'} ${r.f.padEnd(44)} passed ${String(r.passed).padStart(3)} · failed ${String(r.failed).padStart(3)} · skipped ${String(r.skipped).padStart(3)}${r.why ? `  ← ${r.why}` : ''}`);
  }
  const bad = results.filter((r) => !r.ok).length;
  console.log(bad ? `\nDB-TESTS: ❌ ${bad} of ${results.length} suite(s) failed` : `\nDB-TESTS: ✅ all ${results.length} suite(s) passed`);
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error(`db-tests: ${e.stack || e}`);
  process.exit(1);
});
