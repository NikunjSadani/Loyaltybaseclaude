/**
 * LOCAL-ONLY seed for end-to-end verification of the scratch-card module.
 *
 * Creates / refreshes (idempotent — re-run any time):
 *   - tenant `scratchdemo`  (features.scratchCards + scratchOnly ON, branding with a primary colour)
 *       CLIENT_ADMIN + MIS_USER + a sales hierarchy NSM → 2×ZNM (NORTH / SOUTH) → RSM → ASM → SO → 2×XSR
 *   - tenant `loyaltydemo`  (plain trade loyalty, scratch flags OFF) with one CLIENT_ADMIN + one SALES (XSR) user
 *   - one platform GIFSY_ADMIN (home clientId `gifsy`, the operator — not a tenant row)
 *   - client_domains rows `scratchdemo.localhost` / `loyaltydemo.localhost` so the frontend resolves the tenant
 *     from the host locally (the domain map is consulted before the "≤2 labels = bare domain" rule).
 *
 * It does NOT create campaigns, cards or outlets — those are made through the app's own screens.
 *
 * The hierarchy goes through the SAME code path as the admin "Employee Hierarchy" save
 * (AdminCoreService.saveHierarchyConfig): the `employee_hierarchy` ProgramSetting snapshot + persistHierarchy()
 * with DEOLEO_HIERARCHY codes, in one transaction. SalesUser.zone/region are then stamped (reference only — since
 * 2026-12-01 the scratch draw's zone is the ZNM above the rep, so the two zones here are SCR-ZNM-N and SCR-ZNM-S).
 *
 * GUARD: aborts unless current_database() = 'gifsy_scratch_dev'.
 *
 * Run (from the worktree, env loaded from api/.env in the same command):
 *   bash -c 'cd api && set -a && . ./.env && set +a && npx ts-node --compiler-options "{\"module\":\"CommonJS\"}" scripts/seed-scratch-local.ts'
 */
import { PrismaClient, Prisma, UserRole, UserStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import {
  DEOLEO_HIERARCHY,
  persistHierarchy,
  type HierarchyEmployee,
} from '../src/admin-core/hierarchy-persistence';

const REQUIRED_DB = 'gifsy_scratch_dev';

const pool = new Pool({ connectionString: process.env['DATABASE_URL'] });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const GIFSY_CLIENT_ID = 'gifsy';
const SCRATCH = 'scratchdemo';
const LOYALTY = 'loyaltydemo';

type Login = { tenant: string; role: string; name: string; phone: string; note?: string };
const logins: Login[] = [];

async function assertLocalDb(): Promise<void> {
  const rows = await prisma.$queryRaw<{ current_database: string }[]>`SELECT current_database() AS current_database`;
  const db = rows[0]?.current_database;
  if (db !== REQUIRED_DB) {
    throw new Error(`Refusing to seed: connected database is "${db}", expected "${REQUIRED_DB}". Check DATABASE_URL.`);
  }
  console.log(`✓ guard: connected to "${db}"`);
}

const emptyJson = {} as Prisma.InputJsonValue;

async function upsertClient(id: string, internalName: string, branding: object, features: object): Promise<void> {
  await prisma.client.upsert({
    where: { id },
    update: { internalName, status: 'ACTIVE', branding: branding as Prisma.InputJsonValue, features: features as Prisma.InputJsonValue },
    create: {
      id,
      internalName,
      status: 'ACTIVE',
      onboardedAt: new Date(),
      branding: branding as Prisma.InputJsonValue,
      features: features as Prisma.InputJsonValue,
      approvalHierarchy: emptyJson,
      notifications: emptyJson,
      invoicing: emptyJson,
      wallet: emptyJson,
    },
  });
  console.log(`✓ client ${id}  features=${JSON.stringify(features)}`);
}

async function upsertDomain(id: string, clientId: string, domain: string): Promise<void> {
  await prisma.clientDomain.upsert({
    where: { id },
    update: { clientId, domain, isPrimary: true },
    create: { id, clientId, domain, isPrimary: true },
  });
  console.log(`✓ domain ${domain} → ${clientId}`);
}

/** Non-sales staff login, keyed on a fixed id so a re-run takes the update path. */
async function upsertStaff(id: string, clientId: string, role: UserRole, name: string, phone: string): Promise<void> {
  await prisma.user.upsert({
    where: { id },
    update: { clientId, role, name, phone, status: UserStatus.ACTIVE, deletedAt: null },
    create: { id, clientId, role, name, phone, status: UserStatus.ACTIVE },
  });
  logins.push({ tenant: clientId, role, name, phone });
}

/** Mirror of AdminCoreService.saveHierarchyConfig: snapshot + persistHierarchy in one tx. */
async function saveHierarchy(clientId: string, employees: HierarchyEmployee[]): Promise<void> {
  const res = await prisma.$transaction(
    async (tx) => {
      await tx.programSetting.upsert({
        where: { clientId_settingKey: { clientId, settingKey: 'employee_hierarchy' } },
        update: { settingValue: employees as unknown as Prisma.InputJsonValue },
        create: { clientId, settingKey: 'employee_hierarchy', settingValue: employees as unknown as Prisma.InputJsonValue },
      });
      return persistHierarchy(clientId, employees, DEOLEO_HIERARCHY, tx);
    },
    { timeout: 20_000, maxWait: 10_000 },
  );
  console.log(`✓ hierarchy ${clientId}: users=${res.usersUpserted} salesUsers=${res.salesUsersUpserted} links=${res.reportingLinksSet}`);
}

function emp(id: string, roleCode: string, reportsToId: string | null, name: string, mobile: string, tenantId: string): HierarchyEmployee {
  return { id, tenantId, roleCode, roleLabel: roleCode, reportsToId, name, mobile, status: 'ACTIVE' };
}

async function main(): Promise<void> {
  await assertLocalDb();

  // ── GIFSY platform operator ────────────────────────────────────────────────────
  await upsertStaff('scrlocal-gifsy-admin', GIFSY_CLIENT_ID, UserRole.GIFSY_ADMIN, 'Local Gifsy Admin', '9000000001');

  // ── scratchdemo ────────────────────────────────────────────────────────────────
  await upsertClient(
    SCRATCH,
    'Scratch Demo Pvt. Ltd.',
    { displayName: 'Scratch Demo', appName: 'Scratch Demo', primaryColor: '#7c3aed', supportEmail: 'support@scratchdemo.test' },
    { scratchCards: true, scratchOnly: true },
  );
  await upsertDomain('scrlocal-dom-scratchdemo', SCRATCH, 'scratchdemo.localhost');
  await upsertStaff('scrlocal-scratch-admin', SCRATCH, UserRole.CLIENT_ADMIN, 'Scratch HO Admin', '9000000010');
  await upsertStaff('scrlocal-scratch-mis', SCRATCH, UserRole.MIS_USER, 'Scratch MIS Viewer', '9000000011');

  const zones = [
    { key: 'N', zone: 'NORTH', region: 'NORTH-1', base: 21 },
    { key: 'S', zone: 'SOUTH', region: 'SOUTH-1', base: 31 },
  ];
  const ph = (n: number) => `90000000${String(n).padStart(2, '0')}`;
  const scratchEmps: HierarchyEmployee[] = [emp('SCR-NSM', 'NSM', null, 'Nikhil NSM', ph(20), SCRATCH)];
  const zoneOfCode = new Map<string, { zone: string | null; region: string | null }>([['SCR-NSM', { zone: null, region: null }]]);
  for (const z of zones) {
    const c = (r: string) => `SCR-${r}-${z.key}`;
    const chain: [string, string, string | null, string, number][] = [
      [c('ZNM'), 'ZNM', 'SCR-NSM', `${z.zone} ZNM`, z.base],
      [c('RSM'), 'RSM', c('ZNM'), `${z.zone} RSM`, z.base + 1],
      [c('ASM'), 'ASM', c('RSM'), `${z.zone} ASM`, z.base + 2],
      [c('SO'), 'SO', c('ASM'), `${z.zone} SO`, z.base + 3],
      [c('XSR1'), 'XSR', c('SO'), `${z.zone} XSR 1`, z.base + 4],
      [c('XSR2'), 'XSR', c('SO'), `${z.zone} XSR 2`, z.base + 5],
    ];
    for (const [code, role, mgr, name, n] of chain) {
      scratchEmps.push(emp(code, role, mgr, name, ph(n), SCRATCH));
      // Free-text zone stamped for reference only; the scratch zone is the SCR-ZNM-<key> node above each rep.
      zoneOfCode.set(code, { zone: z.zone, region: role === 'ZNM' ? null : z.region });
    }
  }
  await saveHierarchy(SCRATCH, scratchEmps);
  for (const [employeeCode, zr] of zoneOfCode) {
    await prisma.salesUser.update({
      where: { clientId_employeeCode: { clientId: SCRATCH, employeeCode } },
      data: { zone: zr.zone, region: zr.region },
    });
  }
  for (const e of scratchEmps) {
    logins.push({ tenant: SCRATCH, role: `SALES ${e.roleCode}`, name: e.name ?? e.id, phone: e.mobile ?? '', note: `${e.id}${zoneOfCode.get(e.id)?.zone ? ' · ' + zoneOfCode.get(e.id)?.zone : ''}` });
  }

  // ── loyaltydemo (non-scratch control tenant) ───────────────────────────────────
  await upsertClient(
    LOYALTY,
    'Loyalty Demo Pvt. Ltd.',
    { displayName: 'Loyalty Demo', primaryColor: '#0b5d3b', supportEmail: 'support@loyaltydemo.test' },
    { kycApprovalFlow: true, walletModule: true, salesTeamApp: true, scratchCards: false, scratchOnly: false },
  );
  await upsertDomain('scrlocal-dom-loyaltydemo', LOYALTY, 'loyaltydemo.localhost');
  await upsertStaff('scrlocal-loyalty-admin', LOYALTY, UserRole.CLIENT_ADMIN, 'Loyalty HO Admin', '9000000050');
  const loyaltyEmps = [emp('LOY-XSR', 'XSR', null, 'Loyalty XSR', '9000000051', LOYALTY)];
  await saveHierarchy(LOYALTY, loyaltyEmps);
  logins.push({ tenant: LOYALTY, role: 'SALES XSR', name: 'Loyalty XSR', phone: '9000000051', note: 'LOY-XSR' });

  console.log('\nLogins (OTP = FIXED_OTP from api/.env, i.e. 123456):');
  console.table(logins.map((l) => ({ tenant: l.tenant, role: l.role, name: l.name, phone: l.phone, note: l.note ?? '' })));
}

main()
  .catch((e) => {
    console.error('✗ seed failed:', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
