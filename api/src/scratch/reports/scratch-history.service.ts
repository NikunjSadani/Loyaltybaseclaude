/**
 * Scratch cards — Phase 1b B3 + B4 (SCRATCH-CARD-MODULE-DESIGN.md §1 Phase 1b, §5.2 rows *1b*, §8.2, §10A; plan §2
 * OQ-10 / OQ-19). TENANT-SCOPED: every read carries the JWT `clientId`; the campaign is loaded by (id, clientId).
 * GET only — the only writes are the AuditLog EXPORT rows and the §10A "not delivered" bookkeeping the reports
 * service already does on every read (persistDeliveryFailures).
 *
 *   GET /scratch/campaigns/:id/reports/redemption-history.xlsx   one row per card (B3)
 *   GET /scratch/campaigns/:id/unclaimed                          LINK_SENT / OPENED / UPI_CAPTURED, cursor paging (B4)
 *   GET /scratch/campaigns/:id/unclaimed.xlsx                     the same rows for Excel (B4)
 *
 * Who: Excel = HO / Gifsy / MIS (whole brand) and SALES only at ZNM / NSM (their team, OQ-19); every other SALES rung
 * gets a 403 with a plain message (their list is on screen). The unclaimed LIST = every staff reader (SALES = team).
 * MIS is read-only: rows carry `canResend: false` (the resend endpoint itself does not admit MIS either).
 * Masking (D1′ scope, §8.2): the card amount reaches the output ONLY through the reports service's `toRow`
 * (`maskCards`) — SALES never receive an unrevealed amount; the unclaimed Excel carries no amounts at all. SALES history
 * files also leave OUT HO's approval remark and the payout failure reason (HISTORY_INTERNAL_ONLY_HEADERS).
 * Scale: the history file is written row by row (streaming xlsx writer into memory, redemptions read in batches) and
 * REFUSED — never cut short — above SCRATCH_HISTORY_MAX_CARDS card rows, with the count and how to narrow it. The
 * EXPORT audit row is written once the file is built. Manager chains: the (light) reporting edges once, then only the
 * people actually in the page's / batch's chains are read.
 * Unclaimed order (audit 2026-12-02): by the redemption's createdAt + id — immutable, so a resend (which moves
 * linkIssuedAt) never makes a row jump pages. "Days waiting" counts from the redemption; the last-sent date is beside it.
 * Reuses (never re-implements) the reports scope / filters (`where`), delivery (`deliveryOf` + receipts), zone labels.
 */
import { measureOf } from '../measure';
import { LIVE_REDEMPTION } from '../redemptions-admin/redemption-admin.rules';
import { BadRequestException, ForbiddenException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { PassThrough } from 'node:stream';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { buildXlsx } from '../../common/xlsx';
import { createXlsxStreamWriter } from '../../common/xlsx-stream';
import { loadSalesHierarchy } from '../../sales/sales-hierarchy.loader';
import { managerChainOf, type SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';
import { campaignLiveState } from '../campaign-live';
import { rungDisplayLabel } from '../../common/hierarchy-labels';
import { scratchTdsStatusFor } from '../tds/scratch-tds-status';
import { voidedOutsideText } from '../tds/scratch-tds.rules';
import { canExport, seesAmounts, seesDelivery } from './reports.rules';
import {
  exportRefusedMessage,
  ROW_SELECT,
  RowIn,
  SCRATCH_EXPORT_MAX_REDEMPTIONS,
  ScratchReportsService,
  ScratchViewer,
} from './scratch-reports.service';
import { ScratchRedemptionFiltersDto, ScratchRedemptionListQueryDto } from './dto/scratch-reports.dto';
import {
  CardExtra,
  daysSince,
  historyHeadersFor,
  historyRows,
  istText,
  managerChainText,
  PersonNode,
  SheetRedemption,
  UNCLAIMED_HEADERS,
  unclaimedDeliveryProblem,
  unclaimedProgressFilter,
  unclaimedRow,
} from './history.rules';
import { outletMappingEnabledFrom } from '../outlets/outlet-mapping';

/** History Excel cap (card rows). Above it the download is refused with the count — never silently truncated. */
export const SCRATCH_HISTORY_MAX_CARDS = 100_000;
/** Redemptions read per batch while writing the history file. */
export const SCRATCH_HISTORY_BATCH = 1_000;

const HISTORY_SELECT = {
  ...ROW_SELECT,
  cards: {
    select: {
      ...ROW_SELECT.cards.select,
      approvedAt: true,
      approvalRemark: true,
      approvalSubRemark: true,
      utr: true,
      paidAt: true,
      payoutFailureReason: true,
    },
  },
} satisfies Prisma.ScratchRedemptionSelect;
type HistoryIn = Prisma.ScratchRedemptionGetPayload<{ select: typeof HISTORY_SELECT }>;

const PEOPLE_SELECT = {
  id: true,
  employeeCode: true,
  deletedAt: true,
  user: { select: { name: true } },
  hierarchyLevel: { select: { code: true } },
} satisfies Prisma.SalesUserSelect;

const FILTER_KEYS = ['scope', 'progress', 'clubId', 'from', 'to', 'q', 'inList', 'delivery', 'redeemedBy', 'flagged'] as const;
/** The unclaimed list's immutable order (resends never move a row). */
const UNCLAIMED_ORDER: Prisma.ScratchRedemptionOrderByWithRelationInput[] = [{ createdAt: 'asc' }, { id: 'asc' }];

const isoDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** Manager chains for some reps: the reporting edges + only the people in those chains (cached across batches). */
interface People {
  edges: SalesUserEdge[];
  byId: Map<string, PersonNode>;
}

@Injectable()
export class ScratchHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ScratchReportsService,
  ) {}

  /** The tenant's reporting edges (removed included — chains walk THROUGH removed managers). A SALES viewer already has them. */
  private async peopleFor(v: ScratchViewer): Promise<People> {
    const edges = v.sales?.edges ?? (await loadSalesHierarchy(this.prisma, v.clientId));
    return { edges, byId: new Map() };
  }

  /** Read (once) the people in these reps' manager chains — never the whole tenant. */
  private async loadChains(clientId: string, people: People, repIds: string[]): Promise<void> {
    const need = new Set<string>();
    for (const rep of new Set(repIds)) for (const id of managerChainOf(rep, people.edges)) if (!people.byId.has(id)) need.add(id);
    if (!need.size) return;
    const rows = await this.prisma.salesUser.findMany({ where: { clientId, id: { in: [...need] } }, select: PEOPLE_SELECT });
    for (const p of Array.isArray(rows) ? rows : []) people.byId.set(p.id, p);
  }

  private refuseUnlessExporter(v: ScratchViewer) {
    if (!canExport(v.kind, v.sales?.levelCode)) throw new ForbiddenException(exportRefusedMessage(v.clientId));
  }

  private static filtersText(q: ScratchRedemptionFiltersDto): string {
    const parts = FILTER_KEYS.filter((k) => q[k] != null && String(q[k]).trim() !== '').map((k) => `${k}=${String(q[k])}`);
    return parts.length ? parts.join(' · ') : 'None';
  }

  private static scopeText(scope: string, v?: ScratchViewer): string {
    // The zonal admin's "team" is its zone (the ZNM + everyone below, removed people included) — never "below you".
    const zonal = v?.sales?.zonal;
    if (zonal && scope === 'team') return `Your zone${zonal.znm ? ` (${zonal.znm.name})` : ''} — the ${rungDisplayLabel(v!.clientId, 'ZNM')} and everyone below (removed people included)`;
    return scope === 'all' ? 'Whole brand' : scope === 'team' ? 'You and everyone below you (removed people included)' : 'Your own';
  }

  /** A reports `toRow` row + zone label + manager chain → the sheet shape (amounts already masked by toRow). */
  private sheetOf(v: ScratchViewer, row: ReturnType<ScratchReportsService['toRow']>, zoneLabel: string, people: People): SheetRedemption {
    return {
      ...row,
      zoneLabel,
      managers: managerChainText(v.clientId, row.redeemedBy.id, people.edges, people.byId),
    };
  }

  // ── B3: GET /scratch/campaigns/:id/reports/redemption-history.xlsx ──────────────────────────────

  async historyXlsx(user: JwtPayload, campaignId: string, q: ScratchRedemptionFiltersDto) {
    const v = await this.reports.viewer(user);
    this.refuseUnlessExporter(v);
    const c = await this.reports.campaign(v.clientId, campaignId);
    const features = await this.reports.features(v.clientId);
    const state = campaignLiveState(c, features);
    const mapping = outletMappingEnabledFrom(features);
    const { scope, where } = await this.reports.where(v, campaignId, q);
    const [redemptions, cards] = await Promise.all([
      this.prisma.scratchRedemption.count({ where }),
      this.prisma.scratchCard.count({ where: { clientId: v.clientId, campaignId, redemption: { is: where } } }),
    ]);
    if (cards > SCRATCH_HISTORY_MAX_CARDS) {
      throw new UnprocessableEntityException(
        `${plural(cards, 'card')} (${plural(redemptions, 'redemption')}) match — the history download is limited to ` +
          `${SCRATCH_HISTORY_MAX_CARDS.toLocaleString('en-IN')} cards per file. Narrow the dates or filters and download in parts. Nothing was downloaded.`,
      );
    }

    // HO / Gifsy / MIS see the head-office-only columns; SALES (ZNM / NSM) files leave them out.
    const internal = v.kind !== 'SALES';
    // The campaign's measure (scratch/measure.ts) names the before / after columns: cases, or purchase value (₹).
    const measure = measureOf(c.settings);
    const headers = historyHeadersFor(internal, mapping, measure);
    const people = await this.peopleFor(v);
    const now = Date.now();
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (b: Buffer) => chunks.push(b));
    const ended = new Promise<void>((resolve, reject) => {
      sink.on('end', () => resolve());
      sink.on('error', reject);
    });
    const xw = createXlsxStreamWriter(sink);
    const sheet = await xw.addSheet('Card history', headers, { widths: headers.map((h) => Math.min(Math.max(h.length + 2, 12), 40)) });
    let written = 0;
    let redemptionsWritten = 0;
    let voidedOutside = 0;
    let cursor: string | null = null;
    for (;;) {
      const batch: HistoryIn[] = await this.prisma.scratchRedemption.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: SCRATCH_HISTORY_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: HISTORY_SELECT,
      });
      if (!batch.length) break;
      const receipts = await this.reports.receiptsFor(v.clientId, batch);
      const zoneLabel = await this.reports.zoneLabeller(v.clientId, batch.map((r) => r.zoneKey));
      await this.loadChains(v.clientId, people, batch.map((r) => r.redeemedBySalesUser.id));
      // B5b: 194R state per card (internal readers only — the column is head-office-only), read-time join.
      const tds = internal ? await scratchTdsStatusFor(this.prisma, v.clientId, batch.flatMap((r) => r.cards.map((k) => k.id))) : null;
      const isrLabels = await this.reports.isrLabelsFor(v.clientId, features, batch);
      for (const r of batch) {
        const row = this.reports.toRow(r, v, state, now, null, receipts, isrLabels);
        const extras = new Map<string, CardExtra>(r.cards.map((k) => [k.id, { ...k, tds194R: tds?.get(k.id)?.text }]));
        for (const k of r.cards) if (tds?.get(k.id)?.status === 'VOIDED_OUTSIDE') voidedOutside++;
        for (const cells of historyRows(v.clientId, this.sheetOf(v, row, zoneLabel(r.zoneKey), people), extras, { internal, mapping, measure })) {
          await sheet.addRow(cells);
          written++;
        }
        redemptionsWritten++;
      }
      if (batch.length < SCRATCH_HISTORY_BATCH) break;
      cursor = batch[batch.length - 1].id;
    }
    if (written === 0) await sheet.addRow(['No redemptions match these filters.']);
    const about = await xw.addSheet('About', ['Item', 'Value'], { widths: [24, 90] });
    for (const [k, val] of [
      ['Campaign', `${c.name} (${c.code})`],
      ['Downloaded (IST)', istText(new Date(now))],
      ['Scope', ScratchHistoryService.scopeText(scope, v)],
      ['Filters', ScratchHistoryService.filtersText(q)],
      ['Redemptions', redemptionsWritten],
      ['Card rows', written],
      [
        'Amounts',
        seesAmounts(v.kind) ? 'Shown for every card (₹).' : 'Shown only for cards the outlet has scratched — every other card says "Hidden until scratched".',
      ],
      ['Payout columns', 'Blank until the card is in a payment file / paid.'],
      ...(internal
        ? ([['194R (Off-portal payments)', voidedOutside ? `${voidedOutsideText(voidedOutside)} — those cards are still paid; fix them by hand in Off-portal payments.` : voidedOutsideText(0)]] as Array<[string, string]>)
        : []),
      ...(internal
        ? ([['Delivery columns', 'The latest message of the CURRENT link on each channel. "Sent" means the provider accepted it — only "Delivered" / "Read" confirm delivery.']] as Array<[string, string]>)
        : []),
    ] as Array<[string, string | number]>) {
      await about.addRow([k, val]);
    }
    await xw.finish();
    await ended;
    const buffer = Buffer.concat(chunks);
    // Audited only once the file is built (a failed build leaves no "downloaded" row behind).
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'EXPORT',
        entityType: 'ScratchRedemptionHistoryExport',
        entityId: campaignId,
        newValues: { redemptions: redemptionsWritten, cards: written },
        metadata: {
          clientId: v.clientId,
          campaignId,
          scope,
          filters: { ...q },
          role: user.role,
          amountsMasked: !seesAmounts(v.kind),
          internalColumns: internal,
        } as Prisma.InputJsonValue,
      },
    });
    return {
      buffer,
      filename: `scratch-history-${c.code}-${isoDay(new Date(now))}.xlsx`,
      redemptions: redemptionsWritten,
      rows: written,
    };
  }

  // ── B4: unclaimed ───────────────────────────────────────────────────────────────────────────────

  private unclaimedFilters(q: ScratchRedemptionFiltersDto): ScratchRedemptionFiltersDto {
    const pf = unclaimedProgressFilter(q.progress);
    if ('error' in pf) throw new BadRequestException(pf.error);
    return { ...q, progress: pf.progress };
  }

  private unclaimedItem(v: ScratchViewer, r: RowIn, row: ReturnType<ScratchReportsService['toRow']>, zoneLabel: string, people: People, now: number) {
    return {
      ...row,
      zoneLabel,
      managers: managerChainText(v.clientId, row.redeemedBy.id, people.edges, people.byId),
      /** Whole days since the redemption (a resend does NOT reset it — `linkIssuedAt` is the last-sent date). */
      daysWaiting: daysSince(r.createdAt, now),
      /** The current link reached the outlet on NO channel (owner 2026-12-07); null for SALES (no delivery status). */
      // A link Gifsy handed over by hand is not a delivery problem (audit 2026-12-08).
      deliveryProblem: row.delivery ? !row.linkHandedOver && unclaimedDeliveryProblem(row.delivery) : null,
    };
  }

  /** GET /scratch/campaigns/:id/unclaimed — every staff reader; SALES = team (or `mine`), others = brand. */
  async unclaimed(user: JwtPayload, campaignId: string, q: ScratchRedemptionListQueryDto) {
    const v = await this.reports.viewer(user);
    const c = await this.reports.campaign(v.clientId, campaignId);
    const state = campaignLiveState(c, await this.reports.features(v.clientId));
    const { scope, where } = await this.reports.where(v, campaignId, this.unclaimedFilters(q), { linkNotReached: true });
    const limit = q.limit ?? 25;
    if (q.cursor) {
      const anchor = await this.prisma.scratchRedemption.findFirst({ where: { id: q.cursor, clientId: v.clientId, campaignId, ...LIVE_REDEMPTION }, select: { id: true } });
      if (!anchor) throw new BadRequestException('The page marker is no longer valid — reload the list.');
    }
    const [rows, total] = await Promise.all([
      this.prisma.scratchRedemption.findMany({
        where,
        orderBy: UNCLAIMED_ORDER,
        take: limit + 1,
        ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        select: ROW_SELECT,
      }),
      this.prisma.scratchRedemption.count({ where }),
    ]);
    const page = rows.slice(0, limit);
    const now = Date.now();
    const receipts = await this.reports.receiptsFor(v.clientId, page);
    const zoneLabel = await this.reports.zoneLabeller(v.clientId, page.map((r) => r.zoneKey));
    const people = await this.peopleFor(v);
    await this.loadChains(v.clientId, people, page.map((r) => r.redeemedBySalesUser.id));
    return {
      campaign: { id: c.id, name: c.name, code: c.code, ...ScratchReportsService.liveOf(state) },
      scope,
      seesAmounts: seesAmounts(v.kind),
      canExport: canExport(v.kind, v.sales?.levelCode),
      // MIS and the zonal admin (ZTMSE) see the links but never send them (view-only Unclaimed).
      readOnly: v.kind === 'MIS' || !!v.sales?.zonal,
      total,
      items: page.map((r) => this.unclaimedItem(v, r, this.reports.toRow(r, v, state, now, null, receipts), zoneLabel(r.zoneKey), people, now)),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  /** GET /scratch/campaigns/:id/unclaimed.xlsx — ZNM / NSM (team), HO, Gifsy, MIS. No amounts in the file. */
  async unclaimedXlsx(user: JwtPayload, campaignId: string, q: ScratchRedemptionFiltersDto) {
    const v = await this.reports.viewer(user);
    this.refuseUnlessExporter(v);
    const c = await this.reports.campaign(v.clientId, campaignId);
    const state = campaignLiveState(c, await this.reports.features(v.clientId));
    const filters = this.unclaimedFilters(q);
    const { scope, where } = await this.reports.where(v, campaignId, filters, { linkNotReached: true });
    const total = await this.prisma.scratchRedemption.count({ where });
    if (total > SCRATCH_EXPORT_MAX_REDEMPTIONS) {
      throw new UnprocessableEntityException(
        `${plural(total, 'unclaimed link')} match — the download is limited to ${SCRATCH_EXPORT_MAX_REDEMPTIONS.toLocaleString('en-IN')}. ` +
          'Narrow the dates or filters and download in parts. Nothing was downloaded.',
      );
    }
    const rows = await this.prisma.scratchRedemption.findMany({ where, orderBy: UNCLAIMED_ORDER, select: ROW_SELECT });
    const now = Date.now();
    const receipts = await this.reports.receiptsFor(v.clientId, rows);
    const zoneLabel = await this.reports.zoneLabeller(v.clientId, rows.map((r) => r.zoneKey));
    const people = await this.peopleFor(v);
    await this.loadChains(v.clientId, people, rows.map((r) => r.redeemedBySalesUser.id));
    const sheetRows = rows.map((r) =>
      unclaimedRow(v.clientId, this.sheetOf(v, this.reports.toRow(r, v, state, now, null, receipts), zoneLabel(r.zoneKey), people), now, {
        internal: seesDelivery(v.kind),
      }),
    );
    const buffer = buildXlsx([
      { name: 'Unclaimed links', rows: sheetRows.length ? sheetRows : [{ [UNCLAIMED_HEADERS[0]]: 'No unclaimed links match these filters.' }] },
      {
        name: 'About',
        rows: [
          { Item: 'Campaign', Value: `${c.name} (${c.code})` },
          { Item: 'Downloaded (IST)', Value: istText(new Date(now)) },
          { Item: 'Scope', Value: ScratchHistoryService.scopeText(scope, v) },
          { Item: 'Filters', Value: ScratchHistoryService.filtersText(filters) },
          { Item: 'Unclaimed links', Value: rows.length },
          { Item: 'What "unclaimed" means', Value: 'The outlet has not scratched yet: link sent, opened, or UPI given.' },
          { Item: 'Days waiting', Value: 'Whole days since the redemption (a resend does not reset it). "Link last sent" is the newest link.' },
          { Item: 'Resend', Value: 'Sending a new link from the Unclaimed screen stops the old link working.' },
        ],
      },
    ]);
    // Audited once the file is built.
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'EXPORT',
        entityType: 'ScratchUnclaimedExport',
        entityId: campaignId,
        newValues: { redemptions: rows.length },
        metadata: { clientId: v.clientId, campaignId, scope, filters: { ...q }, role: user.role } as Prisma.InputJsonValue,
      },
    });
    return { buffer, filename: `scratch-unclaimed-${c.code}-${isoDay(new Date(now))}.xlsx`, rows: rows.length };
  }
}
