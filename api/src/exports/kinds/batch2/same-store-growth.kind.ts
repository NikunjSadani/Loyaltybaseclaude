/**
 * Same-store sales growth — the Excel behind the admin Overview card
 * (GET /v1/admin/dashboard/same-store-growth/export, or POST admin/exports {kind:'same-store-growth'}).
 *
 * Sheets: About (summary + every definition) · Bridge (each step, its % of the current period's sales, its definition)
 * · Outlets. Rows are EXACTLY the outlets the card counts (same loader: admin-core/dashboards/same-store-growth.ts →
 * rows): one row per outlet active in either period (same store / started billing — split into newly onboarded /
 * restarted when the tenant has a new-outlet cut-off, + a "KYC first approved on" column — / lost / deactivated),
 * sorted declining → flat → growing → started billing → lost → deactivated, then by change ascending. At most one row per outlet → streams instantly. When there is nothing to compare,
 * the About sheet says why (the SAME `reason` text the card shows) and the outlet sheet is empty — never a silent
 * blank file. Every string cell is formula-injection-guarded by the stream writer (cellSafe).
 */
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { istDateTimeCell, istMonthKey } from '../../../common/ist-date';
import { outletTypeSummary, withOutletTypeLabel, type ExportKindDef, type ExportRunContext } from '../../export-kinds';
import type { XlsxStreamWriter } from '../../../common/xlsx-stream';
import { labelForCode, loadOutletTypeDisplayNamesByCode } from '../../../common/outlet-type-display';
import {
  dayWords,
  loadSameStoreGrowth,
  parseSameStoreFilters,
  type SameStoreFilters,
  STATUS_LABEL,
} from '../../../admin-core/dashboards/same-store-growth';
import { OVERVIEW_KYC_SCOPE_NOTE } from '../../../admin-core/dashboards/overview-kyc-scope';
import { unitSuffix } from './billing-progress.kind';
import { monthWords } from './kind-support';

export const SAME_STORE_GROWTH_KIND_ID = 'same-store-growth';

/** `outletTypeLabel`: server-set at request time — the tenant's label for `outletType` (Downloads summary only). */
export type SameStoreGrowthExportParams = SameStoreFilters & { outletTypeLabel?: string };

const COMPARE_WORDS = { MOM: 'Month on month', QOQ: 'Quarter on quarter', YOY: 'Year on year' } as const;

export function describeSameStoreExport(p: SameStoreGrowthExportParams): string {
  const parts = [`Same-store growth — ${COMPARE_WORDS[p.compare]} — ${p.month ? monthWords(p.month) : 'current month'}`];
  if (p.program) parts.push(`Program: ${p.program}`);
  if (p.outletType) parts.push(`Outlet type: ${outletTypeSummary(p)}`);
  if (p.managerId) parts.push('One manager’s team');
  return parts.join(' · ');
}

async function run(ctx: ExportRunContext, p: SameStoreGrowthExportParams, out: XlsxStreamWriter): Promise<{ rowCount: number }> {
  const d = await loadSameStoreGrowth(ctx.prisma, ctx.clientId, p, ctx.now);
  // Per-tenant outlet-type display names (Bajaj SSS→"RLP"); empty for Deoleo ⇒ the code, unchanged.
  const typeDisplay = await loadOutletTypeDisplayNamesByCode(ctx.prisma, ctx.clientId);
  const suffix = unitSuffix(d.kpi?.unit);
  const cur = d.periods.current;
  const prev = d.periods.previous;
  const periodWords = (x: typeof cur) => (x.partial ? `${x.label} — read as ${x.readLabel} (up to day ${x.partial.toDay} of ${monthWords(x.partial.month)})` : x.label);
  const cutoff = d.newOutletCutoff;

  const about = await out.addSheet('About', ['Field', 'Value'], { widths: [28, 90] });
  const aboutRows: Array<[string, string]> = [
    ['Report', 'Same-store sales growth'],
    ['Compare', COMPARE_WORDS[d.compare]],
    ['Current period', periodWords(cur)],
    ['Previous period', periodWords(prev)],
    ['KPI', d.kpi ? `${d.kpi.label} (${d.kpi.code})` : 'No enabled KPI'],
    ['Outlets counted', d.kycScope === 'APPROVED' ? OVERVIEW_KYC_SCOPE_NOTE : 'Every outlet in the outlet master'],
    ['Status', d.comparable ? 'Compared' : (d.reason ?? 'Not available')],
  ];
  if (d.comparable && d.totals && d.sameStore && d.new && d.lost && d.deactivated) {
    aboutRows.push(
      ['Previous total', String(d.totals.previous)],
      ['Current total', String(d.totals.current)],
      ['Same stores', `${d.sameStore.outlets} outlets: ${d.sameStore.previous} → ${d.sameStore.current} (${d.sameStore.growthPct === null ? '—' : `${d.sameStore.growthPct}%`})`],
      ['Started billing', `${d.new.outlets} outlets: ${d.new.value}`],
      ['New-outlet cut-off', cutoff ? `KYC approved on or after ${dayWords(cutoff)} = newly onboarded` : 'Not set — started billing is not split'],
    );
    if (cutoff && d.newlyOnboarded && d.restarted) {
      aboutRows.push(
        ['Newly onboarded', `${d.newlyOnboarded.outlets} outlets: ${d.newlyOnboarded.value}`],
        ['Restarted outlets', `${d.restarted.outlets} outlets: ${d.restarted.value}${d.restarted.noApprovalDate > 0 ? ` (${d.restarted.noApprovalDate} with no approval date)` : ''}`],
      );
    }
    aboutRows.push(
      ['Lost outlets (live)', `${d.lost.outlets} outlets: ${d.lost.value}`],
      ['Deactivated outlets', `${d.deactivated.outlets} outlets: ${d.deactivated.value}`],
    );
    if (d.notCounted) {
      const n = d.notCounted;
      aboutRows.push(
        ['Not counted: not in outlet master', `${n.notInOutletMaster.outlets} codes (previous ${n.notInOutletMaster.previous}, current ${n.notInOutletMaster.current}) — tenant-wide`],
        ['Not counted: outside KPI scope', `${n.outsideKpiScope.outlets} outlets (previous ${n.outsideKpiScope.previous}, current ${n.outsideKpiScope.current})`],
        ['Not counted: removed outlets not in day-by-day data', `${n.notInDayData.outlets} outlets (monthly values: previous ${n.notInDayData.previous}, current ${n.notInDayData.current})`],
        ['Not counted: KYC not yet approved', `${n.kycNotApproved.outlets} outlets with sales in either period, removed outlets included (previous ${n.kycNotApproved.previous}, current ${n.kycNotApproved.current})`],
      );
    }
    d.notes.forEach((t, i) => aboutRows.push([`Note ${i + 1}`, t]));
  }
  aboutRows.push(
    ['Program', p.program ?? 'All programs'],
    ['Outlet type', p.outletType ? labelForCode(typeDisplay, p.outletType, p.outletType) : 'All outlet types'],
    ['Manager', p.managerId ? (d.managerName ?? 'Unknown manager') + ' (and their team)' : 'Everyone'],
    ['Data as of', d.asOf ?? 'No sales uploaded yet'],
    ['Generated at (IST)', istDateTimeCell(ctx.now)],
  );
  for (const [k, v] of Object.entries(d.definitions)) aboutRows.push([`Definition: ${k}`, v]);
  for (const r of aboutRows) await about.addRow(r);

  // "How the total moved" — the card's bridge, step by step, with each step's share of the current period's total
  // and its definition (the same text as the on-screen hover). Empty when there is nothing to compare.
  const bridge = await out.addSheet(
    'Bridge',
    ['Step', `Amount${suffix}`, `% of ${cur.shortLabel} sales`, 'Definition'],
    { widths: [34, 18, 18, 110] },
  );
  for (const s of d.bridge) {
    await bridge.addRow([s.label, s.value, s.shareOfCurrentPct ?? '—', d.definitions[s.definitionKey] ?? '']);
  }

  const statusWords = (r: (typeof d.rows)[number]) =>
    r.status === 'RESTARTED' && r.onboardedOn === null ? `${STATUS_LABEL.RESTARTED} (no approval date)` : STATUS_LABEL[r.status];

  const headers = [
    'Outlet Code',
    'Outlet Name',
    'Outlet Type',
    'Program',
    'Sales chain (top → rep)',
    'Outlet status',
    `Previous${suffix}`,
    `Current${suffix}`,
    `Change${suffix}`,
    'Change %',
    'Status',
    // Only with a new-outlet cut-off (the split is decided by it); the date is the outlet's first KYC approval (IST).
    ...(cutoff ? ['KYC first approved on'] : []),
  ];
  const sheet = await out.addSheet('Outlets', headers);
  let rowCount = 0;
  for (const r of d.rows) {
    await sheet.addRow([
      r.outletCode,
      r.outletName,
      r.outletType ? labelForCode(typeDisplay, r.outletType, r.outletType) : '',
      r.program ?? '',
      r.managerChain,
      r.live ? 'Live' : 'Removed',
      r.previous,
      r.current,
      r.change,
      r.changePct ?? '',
      statusWords(r),
      ...(cutoff ? [r.onboardedOn ?? 'no approval date'] : []),
    ]);
    rowCount++;
  }
  return { rowCount };
}

export const SAME_STORE_GROWTH_KIND: ExportKindDef<SameStoreGrowthExportParams> = {
  kind: SAME_STORE_GROWTH_KIND_ID,
  label: 'Same-store growth',
  // Same as GET /v1/admin/dashboard/same-store-growth (AdminDashboardController).
  access: { roles: ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER'], permission: 'reports:read' },
  parseParams: (raw: unknown, _user: JwtPayload) => withOutletTypeLabel((r) => parseSameStoreFilters(r), raw),
  isHeavy: () => false,
  describeParams: describeSameStoreExport,
  labelsOutletType: true,
  fileName: (p, now) => `same-store-growth-${p.compare.toLowerCase()}-${p.month ?? istMonthKey(now)}.xlsx`,
  run,
};
