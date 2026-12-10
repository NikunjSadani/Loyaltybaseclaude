/**
 * Register-upload guard (owner 2026-12-08, decision c — "Outlet beats + ISR mapping" clients ONLY): an Off-portal
 * payments upload row whose Outlet ID is an old `NOID-<id>` reference of a scratch outlet that has since got its real
 * ID (or was marked "same shop" as another outlet) is REFUSED with "this outlet is now X" — otherwise a hand-made row
 * would land on the dead reference and split that shop's 194R across two keys. Every other client: no read, no change.
 */
import type { Prisma } from '@prisma/client';
import { outletMappingEnabled } from '../outlets/outlet-mapping';

type Reader = Pick<Prisma.TransactionClient, 'scratchOutlet' | 'client'>;

/** upper(NOID-<id>) key → the refusal for that row. Empty when the switch is off or no key is a NOID reference. */
export async function movedNoIdReferences(db: Reader, clientId: string, outletKeys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const noid = outletKeys.filter((k) => k.startsWith('NOID-'));
  if (!noid.length) return out;
  if (!(await outletMappingEnabled(db as never, clientId))) return out;
  const ids = noid.map((k) => k.slice(5).toLowerCase());
  const outlets = await db.scratchOutlet.findMany({ where: { clientId, id: { in: ids } }, select: { id: true, outletCode: true, tdsSameAsOutletId: true } });
  const sameAsIds = outlets.map((o) => o.tdsSameAsOutletId).filter((x): x is string => !!x);
  const sameAs = new Map(
    (sameAsIds.length ? await db.scratchOutlet.findMany({ where: { clientId, id: { in: sameAsIds } }, select: { id: true, outletCode: true } }) : []).map((x) => [x.id, x.outletCode]),
  );
  for (const o of outlets) {
    const now = o.outletCode || (o.tdsSameAsOutletId ? sameAs.get(o.tdsSameAsOutletId) : '') || '';
    if (now) out.set(`NOID-${o.id.toUpperCase()}`, `Outlet ID "NOID-${o.id}" is an old reference — this outlet is now ${now}. Use Outlet ID ${now}.`);
  }
  return out;
}
