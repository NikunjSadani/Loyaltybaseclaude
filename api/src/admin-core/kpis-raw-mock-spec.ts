/**
 * Test-only (not a suite — the file name ends in `-spec.ts`): a `$queryRaw` mock for AdminCoreService.dashboardKpis,
 * whose partner-grain figures are raw SQL joined to the approved-KYC subquery (overview-kyc-scope.ts
 * `approvedPartnerIdsSql`, owner 2026-12-09). Each query carries a `/* kpi:<name> *\/` marker; the mock answers by
 * marker and every call can be read back as `{ sql, values }` (Prisma.sql — nested fragments flattened).
 * The SQL itself is executed on real Postgres in dashboards/overview-kyc-scope.pglite.spec.ts.
 */
import { Prisma } from '@prisma/client';

export interface KpiRawRows {
  activePartners?: number;
  pendingVisibility?: number;
  wallets?: { pos: number; neg: number; negN: number };
  payoutSummary?: Array<{ status: string; n: number; amt: bigint | number }>;
  pendingPayouts?: { n: number; amt: bigint | number };
  kycNotApprovedOutlets?: { total: number; approved: number };
  approvedOutletIds?: string[];
}

export function kpiRawMock(rows: () => KpiRawRows) {
  return jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const s = Prisma.sql(strings, ...(values as Prisma.Sql[]));
    const key = /\/\* kpi:(\w+) \*\//.exec(s.sql)?.[1];
    const r = rows();
    switch (key) {
      case 'activePartners': return [{ n: r.activePartners ?? 0 }];
      case 'pendingVisibility': return [{ n: r.pendingVisibility ?? 0 }];
      case 'wallets': return [r.wallets ?? { pos: 0, neg: 0, negN: 0 }];
      case 'payoutSummary': return r.payoutSummary ?? [];
      case 'pendingPayouts': return [r.pendingPayouts ?? { n: 0, amt: 0 }];
      case 'kycNotApprovedOutlets': return [r.kycNotApprovedOutlets ?? { total: 0, approved: 0 }];
      case 'approvedOutletIds': return (r.approvedOutletIds ?? []).map((id) => ({ id }));
      default: throw new Error(`unexpected raw query: ${s.sql}`);
    }
  });
}

/** The `{ sql, values }` of the (first) raw call carrying `/* kpi:<key> *\/` — undefined when it was not run. */
export function kpiRawCall(fn: jest.Mock, key: string): { sql: string; values: unknown[] } | undefined {
  for (const c of fn.mock.calls) {
    const s = Prisma.sql(c[0] as TemplateStringsArray, ...(c.slice(1) as Prisma.Sql[]));
    if (s.sql.includes(`/* kpi:${key} */`)) return { sql: s.sql, values: s.values };
  }
  return undefined;
}

/** True when the SQL joins the approved-KYC subquery (latest submission APPROVED, account active, not removed). */
export function joinsApprovedOwners(sql: string): boolean {
  return /JOIN \(SELECT acp\."id" FROM "channel_partners" acp/.test(sql) && sql.includes(`= 'APPROVED'`) && sql.includes('LIMIT 1');
}
