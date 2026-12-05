import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';

/**
 * Shared `program` filter plumbing for the admin dashboards (Overview `/kpis`, `/program-health`,
 * `/billing-progress`). Mirrors the KYC dashboard's program filter (AdminCoreService.kycDashboard), with
 * whitespace tolerance:
 *   - the filter value is a TRIMMED Outlet.programName; it matches EVERY stored raw variant that trims to it
 *     ("Gold", "Gold ", " Gold" are one program — see `loadProgramCatalog`);
 *   - '' / whitespace / absent = no filter (the response is byte-identical to the unfiltered one);
 *   - an unknown program is NOT an error — it simply matches no outlet, so every number is 0;
 *   - the dropdown source (`availablePrograms`) is the tenant's distinct TRIMMED, non-empty
 *     Outlet.programName values, never narrowed by the active filter.
 * (The KYC dashboard keeps its own exact-match filter — unchanged.)
 * The optional `outletType` filter (KYC + Program Health) is defined at the bottom of this file.
 */

/** Longest accepted filter value (program names are short labels; this only blocks abuse). */
export const DASHBOARD_FILTER_MAX_LEN = 200;

/**
 * Normalise an optional string query param: absent / '' / whitespace → null; otherwise the trimmed value.
 * Throws 400 for a non-string (e.g. a repeated `?program=a&program=b`) or an over-long value.
 */
export function normalizeFilterParam(raw: unknown, name: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new BadRequestException(`\`${name}\` must be a single text value.`);
  const v = raw.trim();
  if (v.length === 0) return null;
  if (v.length > DASHBOARD_FILTER_MAX_LEN) {
    throw new BadRequestException(`\`${name}\` is too long (max ${DASHBOARD_FILTER_MAX_LEN} characters).`);
  }
  return v;
}

/**
 * The LIVE-outlet condition shared by the billing roster and the partner-level program match: not deleted,
 * not deactivated, not PARKED / NOT_INTERESTED. NEVER `isActive:true` (that would drop KYC-pending outlets,
 * which do bill). `kycIntent notIn` drops NULL rows in Prisma, so it is OR-wrapped with the (majority)
 * NULL-intent branch.
 */
export function liveOutletWhere(): Prisma.OutletWhereInput {
  return {
    deletedAt: null,
    deactivatedAt: null,
    OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
  };
}

/** In-memory twin of `liveOutletWhere` for an already-loaded outlet row (keep the two in step). */
export function isLiveOutletRow(o: { deletedAt: Date | null; deactivatedAt: Date | null; kycIntent: string | null }): boolean {
  return o.deletedAt == null && o.deactivatedAt == null && (o.kycIntent == null || !['NOT_INTERESTED', 'PARKED'].includes(o.kycIntent));
}

export interface ProgramCatalog {
  /** Distinct trimmed, non-empty program names, sorted. */
  available: string[];
  /** Every stored raw Outlet.programName that trims to `program` ([] for an unknown program). */
  variantsOf(program: string): string[];
}

/**
 * One query: the tenant's raw distinct Outlet.programName values (non-deleted outlets), folded by trim.
 */
export async function loadProgramCatalog(prisma: PrismaService, clientId: string): Promise<ProgramCatalog> {
  const rows = await prisma.outlet.findMany({
    where: { clientId, deletedAt: null, programName: { not: null } },
    select: { programName: true },
    distinct: ['programName'],
    orderBy: { programName: 'asc' },
  });
  const byTrimmed = new Map<string, string[]>();
  for (const r of rows ?? []) {
    const raw = r.programName;
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (!t) continue;
    const list = byTrimmed.get(t) ?? [];
    if (!list.includes(raw)) list.push(raw);
    byTrimmed.set(t, list);
  }
  const available = [...byTrimmed.keys()].sort((a, b) => a.localeCompare(b));
  return { available, variantsOf: (p) => [...(byTrimmed.get(p.trim()) ?? [])] };
}

/** The dropdown source only (see `loadProgramCatalog`). */
export async function loadAvailablePrograms(prisma: PrismaService, clientId: string): Promise<string[]> {
  return (await loadProgramCatalog(prisma, clientId)).available;
}

/** Outlet `programName` condition for the selected program's raw variants (`in: []` = matches nothing). */
export function programNameIn(variants: readonly string[]): { in: string[] } {
  return { in: [...variants] };
}

/**
 * Relation filter tying a ChannelPartner to the selected program via the LIVE outlets it OWNS
 * (OutletOwner → Outlet.programName ∈ variants, live-outlet condition). GRAIN NOTE (same as the KYC dashboard):
 * a partner owning outlets in two programs counts in EACH program, so per-program figures need not sum to
 * the total. A partner whose only outlet in the program is deleted / parked / not-interested does NOT count.
 * Returns `{}` when unfiltered (`variants` null) so the caller's `where` is unchanged.
 */
export function partnerProgramScope(
  variants: readonly string[] | null,
): { outlets?: { some: Prisma.OutletWhereInput } } {
  return variants ? { outlets: { some: { programName: programNameIn(variants), ...liveOutletWhere() } } } : {};
}

// ─── Outlet-type filter (KYC + Program Health dashboards) ────────────────────────────────────────
//
// The SAME definition of "outlet type" as the Overview billing-progress card (billing-progress.ts): the outlet's
// OutletType.code, matched EXACTLY as stored (the filter value is only the trimmed query param), and the dropdown
// is the distinct non-blank codes of the tenant's LIVE roster (liveOutletWhere) — never narrowed by any filter.
// An unknown type simply matches no outlet (numbers 0), never an error.

/** Outlet `where` fragment for the selected outlet type (`{}` when unfiltered — the where is then unchanged). */
export function outletTypeWhere(outletType: string | null): Prisma.OutletWhereInput {
  return outletType ? { outletType: { code: outletType } } : {};
}

/**
 * Partner relation filter for the program AND/OR outlet-type filters: the partner OWNS ≥1 LIVE outlet that is in
 * the program (every raw variant) AND of the outlet type — both conditions on the SAME outlet. With only a program
 * this is exactly `partnerProgramScope(variants)`; with neither it is `{}` (caller's where unchanged). Same grain
 * note as partnerProgramScope: a partner owning outlets of two types counts in EACH type.
 */
export function partnerOutletScope(
  variants: readonly string[] | null,
  outletType: string | null,
): { outlets?: { some: Prisma.OutletWhereInput } } {
  if (!variants && !outletType) return {};
  return {
    outlets: {
      some: {
        ...(variants ? { programName: programNameIn(variants) } : {}),
        ...outletTypeWhere(outletType),
        ...liveOutletWhere(),
      },
    },
  };
}

/**
 * The outlet-type dropdown source: distinct non-blank OutletType.code values of the tenant's LIVE outlets, sorted —
 * the same list billing-progress builds from its live roster. One query (OutletType rows that have ≥1 live outlet of
 * this tenant), deduped by code (codes are not unique across OutletType rows).
 */
export async function loadAvailableOutletTypes(prisma: PrismaService, clientId: string): Promise<string[]> {
  const rows = await prisma.outletType.findMany({
    where: { outlets: { some: { clientId, ...liveOutletWhere() } } },
    select: { code: true },
  });
  const codes = new Set<string>();
  for (const r of rows ?? []) {
    if (typeof r?.code === 'string' && r.code.trim().length > 0) codes.add(r.code);
  }
  return [...codes].sort((a, b) => a.localeCompare(b));
}
