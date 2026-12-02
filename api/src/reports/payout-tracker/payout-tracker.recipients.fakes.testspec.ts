/**
 * Test-only in-memory stand-ins for the payout-tracker recipients editor specs (NOT a *.spec.ts, and excluded from the
 * build by tsconfig.build's "**\/*spec.ts"; never imported by app code). Models just the Prisma calls
 * PayoutTrackerRecipientsService makes.
 */
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import type { Permission } from '../../common/rbac/permissions';

export interface FakeRow {
  id: string;
  clientId: string;
  settingKey: string;
  settingValue: unknown;
  updatedAt: Date;
  updatedById?: string | null;
}

/** jsonb equality: same content, key order irrelevant (realm-safe — no prototype checks). */
function jsonbEqual(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
      : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

export function makeFakePrisma(opts: { clients?: string[]; rows?: FakeRow[] } = {}) {
  const clients = new Set(opts.clients ?? ['bajaj', 'deoleo', 'gifsy']);
  const rows = new Map<string, FakeRow>((opts.rows ?? []).map((r) => [`${r.clientId}|${r.settingKey}`, r]));
  const audits: Array<Record<string, any>> = [];
  const users = new Map<string, string>([['u-admin', 'Owner Admin'], ['u-staff', 'Staff Member'], ['u-ca', 'Bajaj Admin']]);

  const prisma: any = {
    client: {
      findUnique: jest.fn(async ({ where }: any) => (clients.has(where.id) ? { id: where.id } : null)),
    },
    programSetting: {
      findUnique: jest.fn(async ({ where }: any) => {
        const k = where.clientId_settingKey;
        const r = rows.get(`${k.clientId}|${k.settingKey}`);
        return r ? { id: r.id, settingValue: structuredClone(r.settingValue), updatedAt: new Date(r.updatedAt) } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const r = [...rows.values()].find((x) => x.id === where.id);
        if (!r || r.updatedAt.getTime() !== (where.updatedAt as Date).getTime()) return { count: 0 };
        // jsonb equality on the stored value (the compare-and-set guard against edits that did not bump updatedAt).
        if (where.settingValue && !jsonbEqual(r.settingValue, where.settingValue.equals)) return { count: 0 };
        // Mirror Postgres timestamp(3): a fresh, strictly later ms value.
        const next = new Date(Math.max(Date.now(), r.updatedAt.getTime() + 1));
        Object.assign(r, { settingValue: structuredClone(data.settingValue), updatedById: data.updatedById, updatedAt: next });
        return { count: 1 };
      }),
    },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date() };
        audits.push(row);
        return row;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const hit = [...audits].reverse().find((a) => a.entityType === where.entityType && a.entityId === where.entityId);
        return hit ? { createdAt: hit.createdAt, actor: { name: users.get(hit.actorId) ?? null } } : null;
      }),
    },
    $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(prisma)),
  };
  return { prisma, rows, audits };
}

/** GifsyRoleService stand-in: role id → permission set. */
export function makeFakeRoles(map: Record<string, Permission[]>) {
  return { getPermissions: jest.fn(async (id?: string | null) => new Set<Permission>(id ? map[id] ?? [] : [])) };
}

/** GifsyTenantGrantService stand-in: userId → granted client ids. */
export function makeFakeGrants(map: Record<string, string[]>) {
  return { hasGrantUncached: jest.fn(async (userId: string, clientId: string) => (map[userId] ?? []).includes(clientId)) };
}

export const USERS = {
  admin: { sub: 'u-admin', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'Owner Admin' },
  adminAssumedDeoleo: { sub: 'u-admin', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: 'Owner Admin', assumed: true },
  adminAssumedBajaj: { sub: 'u-admin', role: 'GIFSY_ADMIN', clientId: 'bajaj', phone: '', name: 'Owner Admin', assumed: true },
  staffWriter: { sub: 'u-staff', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '', name: 'Staff Member', gifsyRoleId: 'role-writer' },
  staffReader: { sub: 'u-staff', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '', name: 'Staff Member', gifsyRoleId: 'role-reader' },
  staffAssumedBajaj: { sub: 'u-staff', role: 'GIFSY_STAFF', clientId: 'bajaj', phone: '', name: 'Staff Member', gifsyRoleId: 'role-writer', assumed: true },
  staffNoRole: { sub: 'u-staff', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '', name: 'Staff Member' },
  staffNoGrant: { sub: 'u-staff-2', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '', name: 'Other Staff', gifsyRoleId: 'role-writer' },
  clientAdmin: { sub: 'u-ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'Bajaj Admin' },
  deoleoClientAdmin: { sub: 'u-ca-d', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: 'Deoleo Admin' },
  misUser: { sub: 'u-mis', role: 'MIS_USER', clientId: 'bajaj', phone: '', name: 'MIS' },
  salesUser: { sub: 'u-so', role: 'SALES_OFFICER', clientId: 'bajaj', phone: '', name: 'SO' },
  partner: { sub: 'u-p', role: 'CHANNEL_PARTNER', clientId: 'bajaj', phone: '', name: 'Partner' },
} satisfies Record<string, JwtPayload>;

export const ROLE_PERMS: Record<string, Permission[]> = {
  'role-writer': ['tenancy:read', 'tenancy:write'],
  'role-reader': ['tenancy:read'],
};
export const GRANTS: Record<string, string[]> = { 'u-staff': ['bajaj'] };

/** A stored Bajaj-like row, `updatedAt` relative to now (never a fixed date). */
export function bajajRow(value: Record<string, unknown> = {}): FakeRow {
  return {
    id: 'ps-bajaj',
    clientId: 'bajaj',
    settingKey: 'payoutTracker',
    settingValue: {
      enabled: true,
      recipients: ['a@bajaj.com', 'b@bajaj.com'],
      cc: ['c@bajaj.com'],
      sendTimeIst: '10:00',
      days: [1, 2, 3, 4, 5, 6],
      sendOnHolidays: false,
      ...value,
    },
    updatedAt: new Date(Date.now() - 3_600_000),
  };
}
