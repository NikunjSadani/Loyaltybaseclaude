/**
 * "Outlet beats + ISR mapping" report columns (owner 2026-12-08, Pladis): the mapped ISR of each outlet as
 * "Name · CODE" (" (removed)" when the rep left). TENANT-SCOPED — every read filters by clientId; ids from other
 * tenants are simply not found (shown as "a removed sales user" by the caller). One batched read per call.
 */
import type { Prisma } from '@prisma/client';

type Reader = { salesUser: Pick<Prisma.TransactionClient['salesUser'], 'findMany'> };

export const UNKNOWN_ISR_LABEL = 'a removed sales user';

/** PURE: the column text for one sales user. */
export function mappedIsrLabel(s: { employeeCode: string; deletedAt: Date | null; user: { name: string | null } | null }): string {
  const name = s.user?.name?.trim();
  return `${name ? `${name} · ` : ''}${s.employeeCode}${s.deletedAt ? ' (removed)' : ''}`;
}

export async function mappedIsrLabels(db: Reader, clientId: string, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter((x): x is string => !!x))];
  const out = new Map<string, string>();
  for (let i = 0; i < uniq.length; i += 1000) {
    const rows = await db.salesUser.findMany({
      where: { clientId, id: { in: uniq.slice(i, i + 1000) } },
      select: { id: true, employeeCode: true, deletedAt: true, user: { select: { name: true } } },
    });
    for (const r of Array.isArray(rows) ? rows : []) out.set(r.id, mappedIsrLabel(r));
  }
  return out;
}

/** The "Mapped ISR" cell / field: the label, "Unmapped" when none. */
export function mappedIsrText(id: string | null | undefined, labels: ReadonlyMap<string, string>): string {
  return id ? (labels.get(id) ?? UNKNOWN_ISR_LABEL) : 'Unmapped';
}
