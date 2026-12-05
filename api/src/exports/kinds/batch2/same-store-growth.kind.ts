/**
 * Same-store sales growth — the Excel behind the admin Overview card
 * (GET /v1/admin/dashboard/same-store-growth/export, or POST admin/exports {kind:'same-store-growth'}).
 *
 * Rows are EXACTLY the outlets the card counts (same loader: admin-core/dashboards/same-store-growth.ts → rows): one
 * row per outlet active in either period (same store / new / lost / deactivated), sorted declining → flat → growing →
 * new → lost → deactivated, then by change ascending. At most one row per outlet → streams instantly. When there is nothing to compare,
 * the About sheet says why (the SAME `reason` text the card shows) and the outlet sheet is empty — never a silent
 * blank file. Every string cell is formula-injection-guarded by the stream writer (cellSafe).
 */
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { istDateTimeCell, istMonthKey } from '../../../common/ist-date';
import type { ExportKindDef, ExportRunContext } from '../../export-kinds';
import type { XlsxStreamWriter } from '../../../common/xlsx-stream';
import {
  loadSameStoreGrowth,
  parseSameStoreFilters,
  type SameStoreFilters,
  STATUS_LABEL,
} from '../../../admin-core/dashboards/same-store-growth';
import { unitSuffix } from './billing-progress.kind';
import { monthWords } from './kind-support';

export const SAME_STORE_GROWTH_KIND_ID = 'same-store-growth';

export type SameStoreGrowthExportParams = SameStoreFilters;

const COMPARE_WORDS = { MOM: 'Month on month', QOQ: 'Quarter on quarter', YOY: 'Year on year' } as const;

export function describeSameStoreExport(p: SameStoreGrowthExportParams): string {
  const parts = [`Same-store growth — ${COMPARE_WORDS[p.compare]} — ${p.month ? monthWords(p.month) : 'current month'}`];
  if (p.program) parts.push(`Program: ${p.program}`);
  if (p.outletType) parts.push(`Outlet type: ${p.outletType}`);
  if (p.managerId) parts.push('One manager’s team');
  return parts.join(' · ');
}

async function run(ctx: ExportRunContext, p: SameStoreGrowthExportParams, out: XlsxStreamWriter): Promise<{ rowCount: number }> {
  const d = await loadSameStoreGrowth(ctx.prisma, ctx.clientId, p, ctx.now);
  const suffix = unitSuffix(d.kpi?.unit);
  const cur = d.periods.current;
  const prev = d.periods.previous;
  const periodWords = (x: typeof cur) => (x.partial ? `${x.label} — up to day ${x.partial.toDay} of ${monthWords(x.partial.month)}` : x.label);

  const about = await out.addSheet('About', ['Field', 'Value'], { widths: [28, 90] });
  const aboutRows: Array<[string, string]> = [
    ['Report', 'Same-store sales growth'],
    ['Compare', COMPARE_WORDS[d.compare]],
    ['Current period', periodWords(cur)],
    ['Previous period', periodWords(prev)],
    ['KPI', d.kpi ? `${d.kpi.label} (${d.kpi.code})` : 'No enabled KPI'],
    ['Status', d.comparable ? 'Compared' : (d.reason ?? 'Not available')],
  ];
  if (d.comparable && d.totals && d.sameStore && d.new && d.lost && d.deactivated) {
    aboutRows.push(
      ['Previous total', String(d.totals.previous)],
      ['Current total', String(d.totals.current)],
      ['Same stores', `${d.sameStore.outlets} outlets: ${d.sameStore.previous} → ${d.sameStore.current} (${d.sameStore.growthPct === null ? '—' : `${d.sameStore.growthPct}%`})`],
      ['New outlets', `${d.new.outlets} outlets: ${d.new.value}`],
      ['Lost outlets (live)', `${d.lost.outlets} outlets: ${d.lost.value}`],
      ['Deactivated outlets', `${d.deactivated.outlets} outlets: ${d.deactivated.value}`],
    );
    if (d.notCounted) {
      const n = d.notCounted;
      aboutRows.push(
        ['Not counted: not in outlet master', `${n.notInOutletMaster.outlets} codes (previous ${n.notInOutletMaster.previous}, current ${n.notInOutletMaster.current}) — tenant-wide`],
        ['Not counted: outside KPI scope', `${n.outsideKpiScope.outlets} outlets (previous ${n.outsideKpiScope.previous}, current ${n.outsideKpiScope.current})`],
        ['Not counted: removed outlets not in day-by-day data', `${n.notInDayData.outlets} outlets (monthly values: previous ${n.notInDayData.previous}, current ${n.notInDayData.current})`],
      );
    }
    d.notes.forEach((t, i) => aboutRows.push([`Note ${i + 1}`, t]));
  }
  aboutRows.push(
    ['Program', p.program ?? 'All programs'],
    ['Outlet type', p.outletType ?? 'All outlet types'],
    ['Manager', p.managerId ? (d.managerName ?? 'Unknown manager') + ' (and their team)' : 'Everyone'],
    ['Data as of', d.asOf ?? 'No sales uploaded yet'],
    ['Generated at (IST)', istDateTimeCell(ctx.now)],
  );
  for (const [k, v] of Object.entries(d.definitions)) aboutRows.push([`Definition: ${k}`, v]);
  for (const r of aboutRows) await about.addRow(r);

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
  ];
  const sheet = await out.addSheet('Outlets', headers);
  let rowCount = 0;
  for (const r of d.rows) {
    await sheet.addRow([
      r.outletCode,
      r.outletName,
      r.outletType ?? '',
      r.program ?? '',
      r.managerChain,
      r.live ? 'Live' : 'Removed',
      r.previous,
      r.current,
      r.change,
      r.changePct ?? '',
      STATUS_LABEL[r.status],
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
  parseParams: (raw: unknown, _user: JwtPayload) => parseSameStoreFilters(raw),
  isHeavy: () => false,
  describeParams: describeSameStoreExport,
  fileName: (p, now) => `same-store-growth-${p.compare.toLowerCase()}-${p.month ?? istMonthKey(now)}.xlsx`,
  run,
};
