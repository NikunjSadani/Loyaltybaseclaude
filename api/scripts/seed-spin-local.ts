/**
 * LOCAL-ONLY seed for end-to-end checks of the Spin-the-Wheel module (platform/docs/plans/SPIN-LOCAL-RUNBOOK.md).
 *
 * Creates / refreshes (idempotent: re-run any time):
 *   spinloyalty   loyalty client + wheel         (portal door and link door)
 *   spinscratch   scratch-only client + wheel    (link door only)
 *   spinonly      wheel-only client              (link door only)
 *   spincontrol   loyalty client, wheel OFF      (must behave exactly as before)
 * Each gets a client admin, an MIS user, the sales chain NSM -> 2 x (ZNM -> RSM -> ASM -> SO -> 2 x XSR) and a
 * `<client>.localhost` domain. The three wheel clients also get one zonal admin per zone; the two loyalty clients get
 * partner logins and outlets. One Gifsy admin (home clientId `gifsy`) works in all of them.
 *
 * It does NOT create campaigns, tiers, gifts or outlet lists: those are made through the app's own screens.
 *
 * The chain goes through the SAME code as the admin "Employee Hierarchy" save (persistHierarchy). Zonal admins are written
 * the way AdminCoreService.enableZonalLevel / createZonalEmployee write them.
 *
 * GUARD: refuses any database other than `gifsy_spin_dev` on localhost:55432.
 *
 * Run: <worktree>/api/node_modules/.bin/ts-node --compiler-options '{"module":"CommonJS"}' <worktree>/api/scripts/seed-spin-local.ts
 */
import { join } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { PrismaClient, Prisma, UserRole, UserStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import {
  DEOLEO_HIERARCHY,
  persistHierarchy,
  resyncZonalReporting,
  type HierarchyEmployee,
} from '../src/admin-core/hierarchy-persistence';
import { ZONAL_LEVEL_CODE, ZONAL_LEVEL_NUMBER } from '../src/sales/zonal';

const REQUIRED_DB = 'gifsy_spin_dev';

// api/.env always wins, so a DATABASE_URL left in the shell can never redirect this seed.
loadEnv({ path: join(__dirname, '..', '.env'), override: true, quiet: true });

function localDatabaseUrl(): string {
  let url: URL;
  try {
    url = new URL(process.env['DATABASE_URL'] ?? '');
  } catch {
    throw new Error('Refusing to seed: api/.env has no valid DATABASE_URL.');
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) && url.port === '55432';
  if (!local || url.pathname !== `/${REQUIRED_DB}` || url.searchParams.has('host') || url.searchParams.has('hostaddr')) {
    throw new Error(`Refusing to seed: DATABASE_URL is not ${REQUIRED_DB} on localhost:55432.`);
  }
  return url.href;
}

const pool = new Pool({ connectionString: localDatabaseUrl() });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function assertLocalDb(): Promise<void> {
  const rows = await prisma.$queryRaw<{ current_database: string }[]>`SELECT current_database() AS current_database`;
  const db = rows[0]?.current_database;
  if (db !== REQUIRED_DB) throw new Error(`Refusing to seed: connected database is "${db}", expected "${REQUIRED_DB}".`);
  console.log(`guard: connected to "${db}"`);
}

const GIFSY_CLIENT_ID = 'gifsy';
const LOYALTY_FEATURES = { kycApprovalFlow: true, walletModule: true, salesTeamApp: true };

interface ClientSpec {
  id: string;
  name: string;
  /** Employee-code prefix. */
  prefix: string;
  /** Third-last digit of every phone of this client: 9000000<digit>NN. */
  digit: number;
  colour: string;
  features: Record<string, boolean>;
  zonal: boolean;
  outlets: OutletSpec[];
}

interface OutletSpec {
  code: string;
  name: string;
  /** NN of the owner's login; outlets with the same number belong to the same partner. */
  owner: number | null;
  /** NN of the outlet's own phone. */
  phone: number;
  city: string;
  state: string;
  /** Employee-code suffix of the assigned rep; null = nobody. */
  rep: string | null;
}

const CLIENTS: ClientSpec[] = [
  {
    id: 'spinloyalty', name: 'Spin Loyalty', prefix: 'LOY', digit: 1, colour: '#0b5d3b', zonal: true,
    features: { ...LOYALTY_FEATURES, spinWheel: true, spinOnly: false, scratchCards: false, scratchOnly: false },
    outlets: [
      { code: 'LOY-O1', name: 'North Single Store', owner: 51, phone: 51, city: 'Delhi', state: 'Delhi', rep: 'XSR1-N' },
      { code: 'LOY-O2', name: 'Two Outlets Store North', owner: 52, phone: 52, city: 'Jaipur', state: 'Rajasthan', rep: 'XSR2-N' },
      { code: 'LOY-O3', name: 'Two Outlets Store South', owner: 52, phone: 52, city: 'Chennai', state: 'Tamil Nadu', rep: 'XSR1-S' },
      { code: 'LOY-O4', name: 'Unassigned South Store', owner: 53, phone: 53, city: 'Kochi', state: 'Kerala', rep: null },
      { code: 'LOY-O5', name: 'North Store Without Login', owner: null, phone: 54, city: 'Lucknow', state: 'Uttar Pradesh', rep: 'XSR1-N' },
    ],
  },
  {
    id: 'spinscratch', name: 'Spin Scratch', prefix: 'SCR', digit: 2, colour: '#7c3aed', zonal: true,
    features: { scratchCards: true, scratchOnly: true, spinWheel: true, spinOnly: false },
    outlets: [],
  },
  {
    id: 'spinonly', name: 'Spin Only', prefix: 'WHL', digit: 3, colour: '#c2410c', zonal: true,
    features: { spinWheel: true, spinOnly: true, scratchCards: false, scratchOnly: false },
    outlets: [],
  },
  {
    id: 'spincontrol', name: 'Spin Control', prefix: 'CTL', digit: 4, colour: '#1d4ed8', zonal: false,
    features: { ...LOYALTY_FEATURES, spinWheel: false, spinOnly: false, scratchCards: false, scratchOnly: false },
    outlets: [
      { code: 'CTL-O1', name: 'Control Store', owner: 51, phone: 51, city: 'Pune', state: 'Maharashtra', rep: 'XSR1-N' },
    ],
  },
];

const ZONES = [
  { key: 'N', zone: 'NORTH', base: 21, zonalPhone: 40 },
  { key: 'S', zone: 'SOUTH', base: 31, zonalPhone: 41 },
];

const logins: { client: string; role: string; name: string; phone: string; note: string }[] = [];
const phoneOf = (c: ClientSpec, n: number) => `9000000${c.digit}${String(n).padStart(2, '0')}`;
const emptyJson = {} as Prisma.InputJsonValue;

/** A login with a fixed id, so a re-run updates it. */
async function upsertUser(id: string, clientId: string, role: UserRole, name: string, phone: string, note = ''): Promise<string> {
  const data = { clientId, role, name, phone, status: UserStatus.ACTIVE };
  await prisma.user.upsert({ where: { id }, update: { ...data, deletedAt: null }, create: { id, ...data } });
  logins.push({ client: clientId, role, name, phone, note });
  return id;
}

async function seedOutletTypes(): Promise<void> {
  for (const [code, name] of [['WHOLESALER', 'Wholesaler'], ['SSS', 'SSS'], ['SUB_STOCKIST', 'Sub-Stockist']]) {
    const id = `spinlocal-type-${code}`;
    await prisma.outletType.upsert({ where: { id }, update: { code, name, isActive: true }, create: { id, code, name } });
    for (const c of CLIENTS) {
      await prisma.outletTypeClientConfig.upsert({
        where: { clientId_outletTypeId: { clientId: c.id, outletTypeId: id } },
        update: { isEnabled: true },
        create: { clientId: c.id, outletTypeId: id },
      });
    }
  }
}

async function seedClient(c: ClientSpec): Promise<void> {
  const data = {
    internalName: `${c.name} Pvt. Ltd.`,
    status: 'ACTIVE' as const,
    branding: { displayName: c.name, appName: c.name, primaryColor: c.colour, supportEmail: `support@${c.id}.test` },
    features: c.features,
  };
  await prisma.client.upsert({
    where: { id: c.id },
    update: data,
    create: { id: c.id, onboardedAt: new Date(), ...data, approvalHierarchy: emptyJson, notifications: emptyJson, invoicing: emptyJson, wallet: emptyJson },
  });
  const domain = { clientId: c.id, domain: `${c.id}.localhost`, isPrimary: true };
  await prisma.clientDomain.upsert({ where: { id: `spinlocal-dom-${c.id}` }, update: domain, create: { id: `spinlocal-dom-${c.id}`, ...domain } });

  await upsertUser(`spinlocal-${c.id}-admin`, c.id, UserRole.CLIENT_ADMIN, `${c.name} Admin`, phoneOf(c, 1));
  await upsertUser(`spinlocal-${c.id}-mis`, c.id, UserRole.MIS_USER, `${c.name} MIS`, phoneOf(c, 2));
}

async function seedChain(c: ClientSpec): Promise<void> {
  const emp = (code: string, roleCode: string, reportsToId: string | null, name: string, n: number): HierarchyEmployee => ({
    id: `${c.prefix}-${code}`, tenantId: c.id, roleCode, roleLabel: roleCode,
    reportsToId: reportsToId && `${c.prefix}-${reportsToId}`, name, mobile: phoneOf(c, n), status: 'ACTIVE',
  });
  const employees = [emp('NSM', 'NSM', null, `${c.prefix} NSM`, 10)];
  for (const { key, zone, base } of ZONES) {
    const name = (role: string) => `${c.prefix} ${zone} ${role}`;
    employees.push(
      emp(`ZNM-${key}`, 'ZNM', 'NSM', name('ZNM'), base),
      emp(`RSM-${key}`, 'RSM', `ZNM-${key}`, name('RSM'), base + 1),
      emp(`ASM-${key}`, 'ASM', `RSM-${key}`, name('ASM'), base + 2),
      emp(`SO-${key}`, 'SO', `ASM-${key}`, name('SO'), base + 3),
      emp(`XSR1-${key}`, 'XSR', `SO-${key}`, name('XSR 1'), base + 4),
      emp(`XSR2-${key}`, 'XSR', `SO-${key}`, name('XSR 2'), base + 5),
    );
  }
  const settingValue = employees as unknown as Prisma.InputJsonValue;
  await prisma.$transaction(
    async (tx) => {
      await tx.programSetting.upsert({
        where: { clientId_settingKey: { clientId: c.id, settingKey: 'employee_hierarchy' } },
        update: { settingValue },
        create: { clientId: c.id, settingKey: 'employee_hierarchy', settingValue },
      });
      await persistHierarchy(c.id, employees, DEOLEO_HIERARCHY, tx);
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
  for (const e of employees) logins.push({ client: c.id, role: `SALES ${e.roleCode}`, name: e.name!, phone: e.mobile!, note: e.id });
}

async function seedZonalAdmins(c: ClientSpec): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const level = await tx.salesHierarchyLevel.upsert({
      where: { clientId_code: { clientId: c.id, code: ZONAL_LEVEL_CODE } },
      update: {},
      create: { clientId: c.id, code: ZONAL_LEVEL_CODE, name: 'ZTMSE', level: ZONAL_LEVEL_NUMBER },
    });
    for (const z of ZONES) {
      const id = `spinlocal-${c.id}-zonal-${z.key}`;
      const employeeCode = `${c.prefix}-ZTMSE-${z.key}`;
      const login = { clientId: c.id, role: UserRole.ZONAL_ADMIN, name: `${c.prefix} ${z.zone} ZTMSE`, phone: phoneOf(c, z.zonalPhone), status: UserStatus.ACTIVE };
      await tx.user.upsert({ where: { id }, update: { ...login, deletedAt: null }, create: { id, ...login } });
      const znm = await tx.salesUser.findUniqueOrThrow({
        where: { clientId_employeeCode: { clientId: c.id, employeeCode: `${c.prefix}-ZNM-${z.key}` } },
        select: { id: true },
      });
      const position = { userId: id, hierarchyLevelId: level.id, isActive: true, zoneZnmId: znm.id };
      await tx.salesUser.upsert({
        where: { clientId_employeeCode: { clientId: c.id, employeeCode } },
        update: { ...position, deletedAt: null },
        create: { clientId: c.id, employeeCode, ...position },
      });
      logins.push({ client: c.id, role: login.role, name: login.name, phone: login.phone, note: `${employeeCode}, zone of ${c.prefix}-ZNM-${z.key}` });
    }
    await resyncZonalReporting(tx, c.id);
  });
}

async function seedOutlets(c: ClientSpec): Promise<void> {
  for (const o of c.outlets) {
    let partnerId: string | null = null;
    if (o.owner !== null) {
      const own = c.outlets.filter((x) => x.owner === o.owner);
      partnerId = `spinlocal-${c.id}-partner-${o.owner}`;
      if (own[0] === o) {
        const ownerName = `${c.prefix} Owner ${o.owner}`;
        const phone = phoneOf(c, o.owner);
        const userId = await upsertUser(
          `spinlocal-${c.id}-user-${o.owner}`, c.id, UserRole.WHOLESALER, ownerName, phone, `partner: ${own.map((x) => x.code).join(' + ')}`,
        );
        const partner = { clientId: c.id, userId, partnerCode: `${c.prefix}-P${o.owner}`, businessName: o.name, ownerName, phone, isActive: true };
        await prisma.channelPartner.upsert({
          where: { id: partnerId },
          update: { ...partner, deletedAt: null },
          create: { id: partnerId, ...partner, onboardedAt: new Date() },
        });
        const walletId = `spinlocal-${c.id}-wallet-${o.owner}`;
        await prisma.wallet.upsert({ where: { id: walletId }, update: {}, create: { id: walletId, partnerId } });
      }
    }
    const id = `spinlocal-outlet-${o.code}`;
    const outlet = {
      clientId: c.id, partnerId, outletTypeId: 'spinlocal-type-WHOLESALER', outletCode: o.code, name: o.name,
      phone: phoneOf(c, o.phone), city: o.city, state: o.state, isActive: true,
      isPrimary: c.outlets.find((x) => x.owner === o.owner) === o,
    };
    await prisma.outlet.upsert({ where: { id }, update: { ...outlet, deletedAt: null }, create: { id, ...outlet } });
    if (o.rep) {
      const rep = await prisma.salesUser.findUniqueOrThrow({
        where: { clientId_employeeCode: { clientId: c.id, employeeCode: `${c.prefix}-${o.rep}` } },
        select: { id: true },
      });
      const assignment = { salesUserId: rep.id, partnerId, outletId: id, unassignedAt: null };
      await prisma.salesUserAssignment.upsert({ where: { id: `spinlocal-assign-${o.code}` }, update: assignment, create: { id: `spinlocal-assign-${o.code}`, ...assignment } });
    }
  }
}

async function main(): Promise<void> {
  await assertLocalDb();
  await upsertUser('spinlocal-gifsy-admin', GIFSY_CLIENT_ID, UserRole.GIFSY_ADMIN, 'Local Gifsy Admin', '9000000001');
  for (const c of CLIENTS) {
    await seedClient(c);
    await seedChain(c);
    if (c.zonal) await seedZonalAdmins(c);
  }
  await seedOutletTypes();
  for (const c of CLIENTS) await seedOutlets(c);
  console.table(logins);
  console.log(`${logins.length} logins ready. OTP = FIXED_OTP in api/.env.`);
}

main()
  .catch((e) => {
    console.error('seed failed:', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
