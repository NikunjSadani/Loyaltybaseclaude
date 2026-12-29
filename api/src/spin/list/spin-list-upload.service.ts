/**
 * Spin-the-Wheel — building the outlet list: Excel or pick from Loyaltybase, both preview → choices → confirm.
 *
 * The preview stores the parsed rows and what each would do. Confirm works everything out again and saves only the rows that
 * would still do EXACTLY what was shown; every other row is listed with the reason. The heavy part runs on one snapshot BEFORE
 * the campaign lock, so outlets keep spinning; under the lock `confirm` proves that nothing changed since, or redoes it.
 *
 * Everything heavy takes the server's one slot for long work (`spinRead`, `spinWrite` with LONG_WORK), one after the other.
 */
import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, SpinCampaign, SpinListUpload } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { ZONE_LISTED_OUTLET } from '../../sales/zonal';
import { isCampaignStopped, lockSpinRows, readDbClock } from '../core';
import { gifsyClientOf, needsConfirmation, LONG_WORK, recordChange, refuseAll, spinRead, spinWrite, toJson, type Tx } from '../setup/spin-write';
import type { SpinChoicesDto, SpinConfirmUploadDto, SpinPickDto, SpinUploadRowsQueryDto, UploadWarningCode } from './dto/spin-list.dto';
import { chunksOf, loadEntryMarks, loadListContext, loadListStamp, loadOutlets, outletIdsByCode, type Db, type EntryMark } from './spin-list.context';
import {
  evaluateSpinList,
  hasOneAnswer,
  ROW_WARNING_TEXT,
  rowFingerprint,
  whyNoAnswer,
  whyNotDifferent,
  type EvaluatedRow,
  type EvaluatedRowFull,
  type SpinRowChoice,
  type SpinRowOutcome,
  type SpinListContext,
  type SpinSpinsMode,
} from './spin-list.evaluate';
import { buildRejectedList, buildSpinListTemplate, cellsOfRow, cleanText, outletIdKey, parseSpinListFile, SPIN_LIST_MAX_ROWS, type SpinListCells, type SpinListRow, type UnusableListRow } from './spin-list.parse';

/** SpinListUpload.pickerFilter: how the upload was made. `filter` only for PICKER. */
interface UploadOptions {
  spinsMode: SpinSpinsMode;
  blankRows: number;
  ignoredColumns: string[];
  /** Set when it is saved: the spins of the whole list just before. */
  spinsBefore?: number;
  filter?: unknown;
}
/** SpinListUpload.rows: the parsed row and what it would do (after confirm: what it did). */
interface StoredRow {
  row: SpinListRow;
  result: EvaluatedRow;
}
/** SpinListUpload.heldRows: the choices made. */
interface StoredChoice {
  rowNumber: number;
  choice: SpinRowChoice;
}

/** What a confirm writes, as JSON text ready to send. */
interface ConfirmPlan {
  results: EvaluatedRow[];
  newEntries: string;
  changedEntries: string;
  changedCount: number;
  changes: string;
  uploadRows: string;
  createdCount: number;
  updatedCount: number;
  rejectedCount: number;
}
/** The work done before the campaign lock, with what is needed to prove under it that nothing changed since. */
interface Checked {
  upload: SpinListUpload;
  stored: StoredRow[];
  marks: EntryMark[];
  stamp: string;
  ctx: SpinListContext;
  plan: ConfirmPlan;
}

const read = <T>(v: Prisma.JsonValue): T => v as unknown as T;
const choicesOf = (u: Pick<SpinListUpload, 'heldRows'>) => new Map(read<StoredChoice[]>(u.heldRows).map((c) => [c.rowNumber, c.choice]));
const shown = ({ values: _values, ...view }: EvaluatedRowFull): EvaluatedRow => view;

/** SpinListUpload.rejectedRows: rows that could not be read, with what was typed. */
type UnusableRow = EvaluatedRow & { cells?: SpinListCells };

const unusableResult = (u: UnusableListRow): UnusableRow => ({
  rowNumber: u.rowNumber,
  outletCode: u.outletCode,
  mobile: u.mobile ?? '',
  name: u.name,
  outcome: 'REJECTED',
  reasons: u.reasons,
  warnings: [],
  notes: [],
  candidates: [],
  candidatesTotal: 0,
  canGiveId: false,
  canBeDifferent: false,
  entryId: null,
  before: null,
  after: null,
  cells: u.cells,
});

const REPEAT_FILE_TEXT = 'This exact file was already saved in this campaign in "add" mode. Saving it again adds the spins a second time.';

@Injectable()
export class SpinListUploadService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Template and picker options ─────────────────────────────────────────────────────────────

  private async campaign(clientId: string, id: string): Promise<SpinCampaign> {
    const c = await this.prisma.spinCampaign.findFirst({ where: { id, clientId } });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  async template(user: JwtPayload, campaignId: string): Promise<{ buffer: Buffer; filename: string }> {
    const clientId = gifsyClientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const rules = await this.prisma.spinRule.findMany({
      where: { clientId, campaignId },
      select: { zoneName: true, tier: { select: { name: true } } },
      orderBy: [{ tier: { sortOrder: 'asc' } }, { zoneKey: 'asc' }],
    });
    return { buffer: buildSpinListTemplate(rules.map((r) => ({ tier: r.tier.name, zone: r.zoneName }))), filename: `wheel-outlets-${c.code}.xlsx` };
  }

  async pickerOptions(user: JwtPayload, campaignId: string) {
    const clientId = gifsyClientOf(user);
    await this.campaign(clientId, campaignId);
    const where = { clientId, ...ZONE_LISTED_OUTLET };
    const { types, zones, states, names, own } = await spinRead(this.prisma, clientId, async (tx) => {
      const types = await tx.outlet.groupBy({ by: ['outletTypeId'], where, _count: true });
      const ids = types.map((t) => t.outletTypeId);
      return {
        types,
        zones: await tx.outlet.groupBy({ by: ['zone'], where, _count: true, orderBy: { zone: 'asc' } }),
        states: await tx.outlet.groupBy({ by: ['state'], where, _count: true, orderBy: { state: 'asc' } }),
        names: await tx.outletType.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
        own: await tx.outletTypeClientConfig.findMany({ where: { clientId, outletTypeId: { in: ids } }, select: { outletTypeId: true, displayName: true } }),
      };
    });
    const nameOf = new Map([...names.map((n) => [n.id, n.name] as const), ...own.flatMap((o) => (o.displayName ? [[o.outletTypeId, o.displayName] as const] : []))]);
    return {
      outletTypes: types.map((t) => ({ id: t.outletTypeId, name: nameOf.get(t.outletTypeId) ?? '', outlets: t._count })).sort((a, b) => a.name.localeCompare(b.name)),
      zones: zones.flatMap((z) => (z.zone ? [{ name: z.zone, outlets: z._count }] : [])),
      states: states.flatMap((s) => (s.state ? [{ name: s.state, outlets: s._count }] : [])),
    };
  }

  // ── Preview ─────────────────────────────────────────────────────────────────────────────────

  private async openCampaign(clientId: string, campaignId: string): Promise<{ campaign: SpinCampaign; now: Date }> {
    const campaign = await this.campaign(clientId, campaignId);
    const now = await readDbClock(this.prisma);
    this.assertRunning(campaign, now);
    return { campaign, now };
  }

  async previewFile(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined, spinsMode: SpinSpinsMode) {
    const clientId = gifsyClientOf(user);
    if (!file?.buffer?.length) refuseAll(['Choose an Excel file to upload.']);
    const { campaign, now } = await this.openCampaign(clientId, campaignId);
    const p = parseSpinListFile(file.buffer);
    if (p.fileError) refuseAll([p.fileError]);
    return this.savePreview(user, campaign, now, p.rows, p.unusable, {
      source: 'EXCEL',
      fileName: cleanText(file.originalname).slice(0, 200) || null,
      fileSha256: p.sha256,
      rowsInFile: p.rowsInFile,
      options: { spinsMode, blankRows: p.blankRows, ignoredColumns: p.ignoredColumns },
    });
  }

  async previewPick(user: JwtPayload, campaignId: string, dto: SpinPickDto) {
    const clientId = gifsyClientOf(user);
    const { campaign, now } = await this.openCampaign(clientId, campaignId);
    const f = dto.filter;
    const codes = (f.outletCodes ?? []).map(cleanText).filter(Boolean);
    if (!f.outletTypeIds?.length && !f.zones?.length && !f.states?.length && !codes.length) refuseAll(['Choose at least one filter: outlet type, zone, state or outlet ID.']);
    const tier = await this.prisma.spinTier.findFirst({ where: { id: dto.tierId, clientId, campaignId } });
    if (!tier) refuseAll(['Choose a tier of this campaign.']);
    if (!cleanText(dto.zoneName)) refuseAll(['Choose a zone.']);

    const where = {
      clientId,
      ...ZONE_LISTED_OUTLET,
      ...(f.outletTypeIds?.length ? { outletTypeId: { in: f.outletTypeIds } } : {}),
      ...(f.zones?.length ? { zone: { in: f.zones } } : {}),
      ...(f.states?.length ? { state: { in: f.states } } : {}),
    };
    const picked = await spinRead(this.prisma, clientId, async (tx) => {
      const ids: string[] = [];
      if (codes.length) {
        for (const part of chunksOf(await outletIdsByCode(tx, clientId, codes))) {
          ids.push(...(await tx.outlet.findMany({ where: { ...where, id: { in: part } }, select: { id: true } })).map((o) => o.id));
        }
      } else {
        ids.push(...(await tx.outlet.findMany({ where, select: { id: true }, take: SPIN_LIST_MAX_ROWS + 1 })).map((o) => o.id));
      }
      if (ids.length > SPIN_LIST_MAX_ROWS) refuseAll([`More than ${SPIN_LIST_MAX_ROWS} outlets match. Choose fewer at a time.`]);
      return loadOutlets(tx, clientId, ids);
    });
    const outlets = picked.sort((a, b) => a.code.localeCompare(b.code));
    const rows: SpinListRow[] = [];
    const unusable: UnusableListRow[] = [];
    outlets.forEach((o, i) => {
      const rowNumber = i + 1;
      if (!o.mobile) {
        const reason = o.blocked ? `This outlet cannot use the wheel now. ${o.blocked}` : 'This outlet has no mobile in Loyaltybase. Add one there, or list it by Excel with a mobile.';
        unusable.push({ rowNumber, outletCode: o.code, mobile: null, name: o.name, reasons: [reason] });
        return;
      }
      rows.push({
        rowNumber,
        outletCode: o.code,
        mobile: o.mobile,
        name: null,
        tier: tier.name,
        zone: cleanText(dto.zoneName),
        spins: dto.spins,
        state: null,
        cases: null,
        email: null,
        employeeCode: null,
        winChance: dto.winChanceBp ?? null,
        pickedOutletId: o.id,
      });
    });
    // Asked for by ID but not picked: listed, never dropped.
    const found = new Set(outlets.map((o) => outletIdKey(o.code)));
    const asked = new Map(codes.map((c) => [outletIdKey(c), c]));
    for (const [key, code] of asked) {
      if (found.has(key)) continue;
      unusable.push({ rowNumber: outlets.length + unusable.length + 1, outletCode: code, mobile: null, name: null, reasons: ['No registered outlet with this ID matches the filters.'] });
    }
    if (rows.length + unusable.length === 0) refuseAll(['No registered outlet matches these filters.']);
    return this.savePreview(user, campaign, now, rows, unusable, {
      source: 'PICKER',
      fileName: null,
      fileSha256: null,
      rowsInFile: rows.length + unusable.length,
      options: { spinsMode: dto.spinsMode, blankRows: 0, ignoredColumns: [], filter: f },
    });
  }

  /** Everything the rules need for these rows and choices. */
  private context(db: Db, campaign: SpinCampaign, now: Date, spinsMode: SpinSpinsMode, rows: SpinListRow[], choices: Map<number, SpinRowChoice>): Promise<SpinListContext> {
    const codes = [...rows.flatMap((r) => r.outletCode ?? []), ...[...choices.values()].flatMap((c) => (c.action === 'NEW_ID' ? [c.outletCode] : []))];
    return loadListContext(db, { campaign, now, spinsMode, codes, mobiles: rows.map((r) => r.mobile), pickedIds: rows.flatMap((r) => r.pickedOutletId ?? []) });
  }

  /** What each row would do. The rules run after the read, so they hold no connection. */
  private async work(campaign: SpinCampaign, now: Date, spinsMode: SpinSpinsMode, rows: SpinListRow[], choices: Map<number, SpinRowChoice>): Promise<EvaluatedRowFull[]> {
    const ctx = await spinRead(this.prisma, campaign.clientId, (tx) => this.context(tx, campaign, now, spinsMode, rows, choices));
    return evaluateSpinList(rows, ctx, choices);
  }

  /** Upload-level warnings to accept, with counts. */
  private async warningsOf(db: Db, u: { campaignId: string; clientId: string; fileSha256: string | null }, spinsMode: SpinSpinsMode, results: EvaluatedRow[]) {
    const out: { code: UploadWarningCode; message: string; count: number }[] = [];
    for (const code of ['STAFF_MOBILE', 'FULL_CHANCE'] as const) {
      const count = results.filter((r) => r.warnings.includes(code)).length;
      if (count) out.push({ code, message: ROW_WARNING_TEXT[code], count });
    }
    if (spinsMode === 'ADD' && u.fileSha256) {
      const count = await db.spinListUpload.count({
        where: { campaignId: u.campaignId, clientId: u.clientId, fileSha256: u.fileSha256, status: 'CONFIRMED', pickerFilter: { path: ['spinsMode'], equals: 'ADD' } },
      });
      if (count) out.push({ code: 'REPEAT_FILE', message: REPEAT_FILE_TEXT, count });
    }
    return out;
  }

  private async savePreview(
    user: JwtPayload,
    campaign: SpinCampaign,
    now: Date,
    rows: SpinListRow[],
    unusable: UnusableListRow[],
    f: { source: 'EXCEL' | 'PICKER'; fileName: string | null; fileSha256: string | null; rowsInFile: number; options: UploadOptions },
  ) {
    const { clientId, id: campaignId } = campaign;
    const results = (await this.work(campaign, now, f.options.spinsMode, rows, new Map())).map(shown);
    const rejected = unusable.map(unusableResult);
    const data = {
      clientId,
      campaignId,
      source: f.source,
      fileName: f.fileName,
      fileSha256: f.fileSha256,
      rowsInFile: f.rowsInFile,
      pickerFilter: toJson(f.options),
      ...this.storedResult(rows.map((row, i) => ({ row, result: results[i] })), rejected),
      rejectedRows: toJson(rejected),
      uploadedById: user.sub,
    };
    // The new row names the campaign, so saving it waits for whoever has the campaign locked.
    const u = await spinWrite(
      this.prisma,
      clientId,
      async (tx) => tx.spinListUpload.create({ data: { ...data, warnings: toJson(await this.warningsOf(tx, { clientId, campaignId, fileSha256: f.fileSha256 }, f.options.spinsMode, results)) } }),
      LONG_WORK,
    );
    return this.view(u);
  }

  private storedResult(rows: StoredRow[], unusable: EvaluatedRow[]) {
    const count = (o: SpinRowOutcome) => rows.filter((r) => r.result.outcome === o).length;
    return { rows: toJson(rows), createdCount: count('NEW'), updatedCount: count('UPDATED'), rejectedCount: count('REJECTED') + unusable.length, heldCount: count('HELD') };
  }

  // ── Reading an upload ───────────────────────────────────────────────────────────────────────

  private async listSpins(db: Db, u: Pick<SpinListUpload, 'clientId' | 'campaignId'>): Promise<number> {
    const { _sum } = await db.spinEntry.aggregate({ where: { clientId: u.clientId, campaignId: u.campaignId }, _sum: { spinsTotal: true } });
    return _sum.spinsTotal ?? 0;
  }

  /** Rows that wait for a choice change nothing yet. */
  private async spinsView(u: SpinListUpload, results: EvaluatedRow[]) {
    const applied = results.filter((r) => r.outcome === 'NEW' || r.outcome === 'UPDATED');
    const change = applied.reduce((n, r) => n + (r.after?.spinsTotal ?? 0) - (r.before?.spinsTotal ?? 0), 0);
    // A saved upload shows its own numbers, whatever happened to the list later.
    const before = u.status === 'CONFIRMED' ? (read<UploadOptions>(u.pickerFilter).spinsBefore ?? null) : await this.listSpins(this.prisma, u);
    return {
      /** Spins of the whole list. Null only for an upload saved before this was recorded. */
      spinsBefore: before,
      spinsAfter: before == null ? null : before + change,
      /** The most spins one outlet of this upload has in all after saving; 0 when no row would be saved. */
      highestSpins: results.reduce((n, r) => (['NEW', 'UPDATED', 'UNCHANGED'].includes(r.outcome) ? Math.max(n, r.resultSpins ?? r.after?.spinsTotal ?? 0) : n), 0),
    };
  }

  private async view(u: SpinListUpload) {
    const o = read<UploadOptions>(u.pickerFilter);
    const outcomes: Record<SpinRowOutcome, number> = { NEW: 0, UPDATED: 0, UNCHANGED: 0, HELD: 0, REJECTED: 0, SKIPPED: 0 };
    const results = this.resultsOf(u);
    for (const r of results) outcomes[r.outcome]++;
    return {
      id: u.id,
      source: u.source,
      fileName: u.fileName,
      status: u.status,
      spinsMode: o.spinsMode,
      filter: o.filter ?? null,
      rowsInFile: u.rowsInFile,
      blankRows: o.blankRows,
      ignoredColumns: o.ignoredColumns,
      /** PREVIEWED: what would happen. CONFIRMED: what happened. */
      outcomes,
      ...(await this.spinsView(u, results)),
      warnings: read<{ code: UploadWarningCode; message: string; count: number }[]>(u.warnings),
      acceptedWarnings: u.acceptedWarnings,
      /** Rows that `sameOutletForAll` would decide now. */
      sameOutletForAllCount: u.status === 'PREVIEWED' ? results.filter(hasOneAnswer).length : 0,
      canConfirm: u.status === 'PREVIEWED' && outcomes.HELD === 0 && outcomes.NEW + outcomes.UPDATED > 0,
      createdAt: u.createdAt,
      confirmedAt: u.confirmedAt,
    };
  }

  private resultsOf(u: Pick<SpinListUpload, 'rows' | 'rejectedRows'>): EvaluatedRow[] {
    return [...read<StoredRow[]>(u.rows).map((r) => r.result), ...read<UnusableRow[]>(u.rejectedRows).map(({ cells: _cells, ...r }) => r)].sort((a, b) => a.rowNumber - b.rowNumber);
  }

  private async upload(db: Db, clientId: string, campaignId: string, id: string): Promise<SpinListUpload> {
    const u = await db.spinListUpload.findFirst({ where: { id, campaignId, clientId, kind: 'LIST' } });
    if (!u) throw new NotFoundException('Upload not found.');
    return u;
  }

  async uploads(user: JwtPayload, campaignId: string) {
    const clientId = gifsyClientOf(user);
    await this.campaign(clientId, campaignId);
    const items = await this.prisma.spinListUpload.findMany({
      where: { clientId, campaignId, kind: 'LIST' },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true, source: true, fileName: true, status: true, rowsInFile: true, createdCount: true, updatedCount: true, rejectedCount: true, heldCount: true,
        uploadedById: true, createdAt: true, confirmedAt: true,
      },
    });
    // Counted by the database, so no rows travel here. Only a SKIP choice leaves a row out, so other uploads are not opened.
    const skipped = await this.prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT u.id, (SELECT count(*)::int FROM jsonb_array_elements(u.rows) r WHERE r->'result'->>'outcome' = 'SKIPPED') AS n
        FROM spin_list_uploads u
       WHERE u."clientId" = ${clientId} AND u."campaignId" = ${campaignId} AND u.id = ANY(${items.map((i) => i.id)})
         AND u."heldRows" @> '[{"choice":{"action":"SKIP"}}]'::jsonb`;
    const skippedOf = new Map(skipped.map((s) => [s.id, s.n]));
    return { items: items.map((i) => ({ ...i, skippedCount: skippedOf.get(i.id) ?? 0 })) };
  }

  async getUpload(user: JwtPayload, campaignId: string, id: string) {
    return this.view(await this.upload(this.prisma, gifsyClientOf(user), campaignId, id));
  }

  async uploadRows(user: JwtPayload, campaignId: string, id: string, q: SpinUploadRowsQueryDto) {
    const u = await this.upload(this.prisma, gifsyClientOf(user), campaignId, id);
    const choices = choicesOf(u);
    const all = this.resultsOf(u).filter((r) => !q.outcome || (q.outcome === 'WARNING' ? r.warnings.length > 0 : r.outcome === q.outcome));
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;
    return {
      items: all.slice((page - 1) * pageSize, page * pageSize).map(({ candidateSet: _set, resultSpins: _spins, ...r }) => ({
        ...r,
        warnings: r.warnings.map((code) => ({ code, message: ROW_WARNING_TEXT[code] })),
        choice: choices.get(r.rowNumber) ?? null,
      })),
      total: all.length,
      page,
      pageSize,
    };
  }

  /** Rejected and left-out rows, as typed, with the reason. */
  async rejectedFile(user: JwtPayload, campaignId: string, id: string): Promise<{ buffer: Buffer; filename: string }> {
    const clientId = gifsyClientOf(user);
    const c = await this.campaign(clientId, campaignId);
    const u = await this.upload(this.prisma, clientId, campaignId, id);
    const rows = [
      ...read<UnusableRow[]>(u.rejectedRows).map((r) => ({
        n: r.rowNumber,
        cells: r.cells ?? { outletCode: r.outletCode ?? '', mobile: r.mobile, name: r.name ?? '' },
        reasons: r.reasons,
      })),
      ...read<StoredRow[]>(u.rows)
        .filter(({ result }) => result.outcome === 'REJECTED' || result.outcome === 'SKIPPED')
        // A pick has no name of its own.
        .map(({ row, result }) => ({ n: row.rowNumber, cells: cellsOfRow({ ...row, name: row.name ?? result.name }), reasons: result.reasons })),
    ].sort((a, b) => a.n - b.n);
    if (!rows.length) refuseAll(['This upload has no rejected or left-out rows.']);
    return { buffer: buildRejectedList(rows), filename: `wheel-outlets-${c.code}-rejected.xlsx` };
  }

  // ── Choices for held rows ───────────────────────────────────────────────────────────────────

  private assertOpenPreview(u: Pick<SpinListUpload, 'status'>): void {
    if (u.status !== 'PREVIEWED') throw new ConflictException(u.status === 'CONFIRMED' ? 'This upload has already been saved.' : 'This upload was discarded. Upload the file again.');
  }

  async choose(user: JwtPayload, campaignId: string, id: string, dto: SpinChoicesDto) {
    const clientId = gifsyClientOf(user);
    const { campaign, now } = await this.openCampaign(clientId, campaignId);
    const u = await this.upload(this.prisma, clientId, campaignId, id);
    this.assertOpenPreview(u);
    const stored = read<StoredRow[]>(u.rows);
    const choices = choicesOf(u);
    const byNumber = new Map(stored.map((r) => [r.row.rowNumber, r]));

    if (dto.sameOutletForAll) {
      for (const { row, result } of stored) {
        if (!hasOneAnswer(result)) continue;
        const [only] = result.candidates;
        choices.set(row.rowNumber, { action: 'SAME_OUTLET', type: only.type, id: only.id });
      }
    }
    const errors: string[] = [];
    for (const c of dto.choices ?? []) {
      const r = byNumber.get(c.rowNumber);
      const held = r?.result.outcome === 'HELD' ? r.result : null;
      const never = held && whyNoAnswer(held);
      if (!r || (r.result.outcome !== 'HELD' && !choices.has(c.rowNumber))) {
        errors.push(`Row ${c.rowNumber} is not waiting for a choice.`);
      } else if (c.action === 'UNDO') {
        choices.delete(c.rowNumber);
      } else if (c.action === 'SKIP') {
        choices.set(c.rowNumber, { action: 'SKIP' });
      } else if (never) {
        errors.push(`Row ${c.rowNumber}: ${never}`);
      } else if (held && whyNotDifferent(held) && ((c.action === 'DIFFERENT_OUTLET' && !held.canBeDifferent) || (c.action === 'NEW_ID' && !held.canGiveId && !r.row.outletCode))) {
        errors.push(`Row ${c.rowNumber}: ${whyNotDifferent(held)}`);
      } else if (c.action === 'DIFFERENT_OUTLET') {
        if (held && !held.canBeDifferent) errors.push(`Row ${c.rowNumber} cannot be a different outlet with this mobile unless it has its own outlet ID, or the other outlet gets one.`);
        else choices.set(c.rowNumber, { action: 'DIFFERENT_OUTLET' });
      } else if (c.action === 'NEW_ID') {
        const outletCode = cleanText(c.outletCode);
        if (r.row.outletCode) errors.push(`Row ${c.rowNumber} already has an outlet ID.`);
        else if (!outletCode) errors.push(`Row ${c.rowNumber}: enter the outlet ID.`);
        else choices.set(c.rowNumber, { action: 'NEW_ID', outletCode });
      } else if (!c.type || !c.id || (r.result.outcome === 'HELD' && !r.result.candidates.some((x) => x.type === c.type && x.id === c.id))) {
        errors.push(`Row ${c.rowNumber}: choose one of the outlets shown.`);
      } else {
        choices.set(c.rowNumber, { action: 'SAME_OUTLET', type: c.type, id: c.id });
      }
    }
    if (errors.length) refuseAll(errors);

    const { spinsMode } = read<UploadOptions>(u.pickerFilter);
    const rows = stored.map((r) => r.row);
    const results = (await this.work(campaign, now, spinsMode, rows, choices)).map(shown);
    const data = {
      ...this.storedResult(rows.map((row, i) => ({ row, result: results[i] })), read<EvaluatedRow[]>(u.rejectedRows)),
      heldRows: toJson([...choices].map(([rowNumber, choice]) => ({ rowNumber, choice }))),
    };
    // Compare-and-set: two tabs choosing at once must not overwrite each other, nor touch a confirmed upload.
    const saved = await spinWrite(
      this.prisma,
      clientId,
      async (tx) =>
        tx.spinListUpload.updateMany({
          where: { id, clientId, status: 'PREVIEWED', updatedAt: u.updatedAt },
          data: { ...data, warnings: toJson(await this.warningsOf(tx, u, spinsMode, results)) },
        }),
      LONG_WORK,
    );
    if (saved.count !== 1) throw this.stale();
    return this.getUpload(user, campaignId, id);
  }

  async discard(user: JwtPayload, campaignId: string, id: string) {
    const clientId = gifsyClientOf(user);
    const u = await this.upload(this.prisma, clientId, campaignId, id);
    this.assertOpenPreview(u);
    await spinWrite(this.prisma, clientId, async (tx) => {
      // Waits for a confirm of the same upload.
      const done = await tx.spinListUpload.updateMany({ where: { id, clientId, status: 'PREVIEWED' }, data: { status: 'DISCARDED' } });
      if (done.count !== 1) throw new ConflictException('This upload has already been saved or discarded.');
      await recordChange(tx, user, campaignId, {
        action: 'UPLOAD_DISCARD',
        entityType: 'UPLOAD',
        entityId: id,
        after: { uploadType: 'OUTLETS', source: u.source, fileName: u.fileName, rowsInFile: u.rowsInFile },
      });
    });
    return this.getUpload(user, campaignId, id);
  }

  // ── Confirm ─────────────────────────────────────────────────────────────────────────────────

  /** Repeating a confirm returns the saved result and writes nothing. */
  async confirm(user: JwtPayload, campaignId: string, id: string, dto: SpinConfirmUploadDto) {
    const clientId = gifsyClientOf(user);
    const checked = await spinRead(this.prisma, clientId, (tx) => this.checkAll(tx, clientId, campaignId, id));
    if (checked) {
      await spinWrite(
        this.prisma,
        clientId,
        async (tx) => {
          const { campaign, now } = await lockSpinRows(tx, { clientId, campaignId, mode: 'UPDATE' });
          const u = await tx.spinListUpload.findFirst({ where: { id, clientId, campaignId }, select: { status: true, updatedAt: true } });
          if (!u) throw new NotFoundException('Upload not found.');
          if (u.status === 'CONFIRMED') return;
          this.assertOpenPreview(u);
          if (u.updatedAt.getTime() !== checked.upload.updatedAt.getTime()) throw this.stale();
          this.assertRunning(campaign, now);

          const plan = await this.recheck(tx, checked, campaign, now);
          const { spinsMode } = read<UploadOptions>(checked.upload.pickerFilter);
          const warnings = await this.warningsOf(tx, checked.upload, spinsMode, plan.results);
          const accepted = dto.acceptWarnings ?? [];
          const open = warnings.filter((w) => !accepted.includes(w.code));
          if (open.length) needsConfirmation(open.map((w) => w.message).join(' '), 'acceptWarnings', { warnings: open });
          await this.save(tx, user, checked.upload, plan, warnings);
        },
        LONG_WORK,
      );
    }
    return this.getUpload(user, campaignId, id);
  }

  private stale(): ConflictException {
    return new ConflictException({ message: 'This upload was changed in another window. Reload and try again.', details: { code: 'STALE' } });
  }

  private assertRunning(campaign: SpinCampaign, now: Date): void {
    if (isCampaignStopped(campaign, now)) refuseAll(['This campaign has stopped. Its outlet list can no longer be changed.']);
  }

  /** Before the lock: the whole check on ONE snapshot, with the marks that `recheck` compares. Null = already saved. */
  private async checkAll(tx: Tx, clientId: string, campaignId: string, id: string): Promise<Checked | null> {
    const campaign = await tx.spinCampaign.findFirst({ where: { id: campaignId, clientId } });
    if (!campaign) throw new NotFoundException('Campaign not found.');
    const upload = await this.upload(tx, clientId, campaignId, id);
    if (upload.status === 'CONFIRMED') return null;
    this.assertOpenPreview(upload);
    const now = await readDbClock(tx);
    this.assertRunning(campaign, now);
    const stored = read<StoredRow[]>(upload.rows);
    const undecided = stored.filter((r) => r.result.outcome === 'HELD').length;
    if (undecided) refuseAll([`${undecided} row(s) still need a choice: same outlet, a different outlet, or leave out.`]);

    const marks = await loadEntryMarks(tx, clientId, campaignId);
    const stamp = await loadListStamp(tx, clientId, campaignId);
    const ctx = await this.contextOf(tx, upload, stored, campaign, now);
    return { upload, stored, marks, stamp, ctx, plan: this.planOf(upload, stored, ctx) };
  }

  private contextOf(tx: Tx, u: SpinListUpload, stored: StoredRow[], campaign: SpinCampaign, now: Date): Promise<SpinListContext> {
    const { spinsMode } = read<UploadOptions>(u.pickerFilter);
    return this.context(tx, campaign, now, spinsMode, stored.map((r) => r.row), choicesOf(u));
  }

  /**
   * Under the campaign lock. Only spins and wins can be written without that lock, so they are the usual change: those entries
   * are brought up to date and the rules run again in memory. Anything else that changed means everything is loaded again.
   */
  private async recheck(tx: Tx, c: Checked, campaign: SpinCampaign, now: Date): Promise<ConfirmPlan> {
    const { clientId, id: campaignId } = campaign;
    const marks = await loadEntryMarks(tx, clientId, campaignId);
    const stamp = await loadListStamp(tx, clientId, campaignId);
    const old = new Map(c.marks.map((m) => [m.id, m]));
    const sameList = marks.length === old.size && marks.every((m) => old.get(m.id)?.version === m.version);
    if (!sameList || stamp !== c.stamp) return this.planOf(c.upload, c.stored, await this.contextOf(tx, c.upload, c.stored, campaign, now));

    const played = new Map<string, EntryMark>();
    for (const m of marks) {
      const was = old.get(m.id)!;
      if (was.spinsUsed !== m.spinsUsed || was.hasWon !== m.hasWon) played.set(m.id, m);
    }
    if (played.size === 0) return c.plan;
    const entries = c.ctx.entries.map((e) => {
      const m = played.get(e.id);
      return m ? { ...e, spinsUsed: m.spinsUsed, hasWon: m.hasWon } : e;
    });
    return this.planOf(c.upload, c.stored, { ...c.ctx, entries, campaign, now });
  }

  /** What this confirm writes, as ready JSON. Only rows that would still do exactly what the preview showed are applied. */
  private planOf(u: SpinListUpload, stored: StoredRow[], ctx: SpinListContext): ConfirmPlan {
    const fresh = evaluateSpinList(stored.map((r) => r.row), ctx, choicesOf(u));
    const apply: EvaluatedRowFull[] = [];
    const results = fresh.map((r, i): EvaluatedRow => {
      const was = stored[i].result;
      if (was.outcome === 'REJECTED' || was.outcome === 'SKIPPED') return was;
      if (rowFingerprint(r) !== rowFingerprint(was)) {
        const why = ['Not saved: something about this outlet changed after the preview. Upload it again.', ...r.reasons];
        return { ...shown(r), outcome: 'REJECTED', reasons: why, warnings: [], before: null, after: null };
      }
      if (r.outcome !== 'UNCHANGED') apply.push(r);
      return shown(r);
    });
    if (apply.length === 0) refuseAll(['No row of this upload can be saved. If the list changed after the preview, upload the file again.']);

    const rows = apply.map((r) => ({ r, id: r.entryId ?? randomUUID() }));
    const values = (outcome: SpinRowOutcome) =>
      rows.filter((x) => x.r.outcome === outcome).map(({ r, id }) => ({ id, ...r.values!, staffAccepted: r.warnings.includes('STAFF_MOBILE') }));
    const updated = values('UPDATED');
    const count = (o: SpinRowOutcome) => results.filter((r) => r.outcome === o).length;
    return {
      results,
      newEntries: JSON.stringify(values('NEW')),
      changedEntries: JSON.stringify(updated),
      changedCount: updated.length,
      changes: JSON.stringify(rows.map(({ r, id }) => ({ id: randomUUID(), entityId: id, before: r.before, after: { ...r.after, uploadId: u.id } }))),
      uploadRows: JSON.stringify(stored.map(({ row }, i) => ({ row, result: results[i] }))),
      createdCount: count('NEW'),
      updatedCount: count('UPDATED'),
      rejectedCount: read<EvaluatedRow[]>(u.rejectedRows).length + count('REJECTED'),
    };
  }

  private async save(tx: Tx, user: JwtPayload, u: SpinListUpload, p: ConfirmPlan, warnings: { code: UploadWarningCode; message: string; count: number }[]): Promise<void> {
    const { clientId, campaignId, id: uploadId } = u;
    const options = JSON.stringify({ ...read<UploadOptions>(u.pickerFilter), spinsBefore: await this.listSpins(tx, u) });
    await tx.$executeRaw`
      INSERT INTO spin_entries (id, "clientId", "campaignId", "outletKey", "outletCode", "outletId", "partnerId", name, mobile, "tierId", "zoneName", "zoneKey",
                                state, email, "casesPurchased", "spinsTotal", "winChanceBp", "employeeCode", "salesUserId",
                                "staffMobileAcceptedAt", "staffMobileAcceptedBy", "lastUploadId", "createdById", "createdAt", "updatedAt")
      SELECT x.id, ${clientId}, ${campaignId}, x."outletKey", x."outletCode", x."outletId", x."partnerId", x.name, x.mobile, x."tierId", x."zoneName", x."zoneKey",
             x.state, x.email, x.cases, x."spinsTotal", x."winChanceBp", x."employeeCode", x."salesUserId",
             CASE WHEN x."staffAccepted" THEN clock_timestamp() AT TIME ZONE 'UTC' END, CASE WHEN x."staffAccepted" THEN ${user.sub} END,
             ${uploadId}, ${user.sub}, clock_timestamp() AT TIME ZONE 'UTC', clock_timestamp() AT TIME ZONE 'UTC'
        FROM jsonb_to_recordset(${p.newEntries}::jsonb) AS x(
             id text, "outletKey" text, "outletCode" text, "outletId" text, "partnerId" text, name text, mobile text, "tierId" text, "zoneName" text,
             "zoneKey" text, state text, email text, cases numeric, "spinsTotal" int, "winChanceBp" int, "employeeCode" text,
             "salesUserId" text, "staffAccepted" boolean)`;

    if (p.changedCount) {
      // spinsUsed and mobile are not written: spins are used only by the draw, and an upload never changes a mobile.
      const n = await tx.$executeRaw`
        UPDATE spin_entries e
           SET "outletKey" = x."outletKey", "outletCode" = x."outletCode", "outletId" = x."outletId", "partnerId" = x."partnerId",
               name = x.name, "tierId" = x."tierId", "zoneName" = x."zoneName", "zoneKey" = x."zoneKey", state = x.state, email = x.email,
               "casesPurchased" = x.cases, "spinsTotal" = x."spinsTotal", "winChanceBp" = x."winChanceBp",
               "employeeCode" = x."employeeCode", "salesUserId" = x."salesUserId",
               "staffMobileAcceptedAt" = CASE WHEN x."staffAccepted" THEN clock_timestamp() AT TIME ZONE 'UTC' ELSE e."staffMobileAcceptedAt" END,
               "staffMobileAcceptedBy" = CASE WHEN x."staffAccepted" THEN ${user.sub} ELSE e."staffMobileAcceptedBy" END,
               "lastUploadId" = ${uploadId}, version = e.version + 1, "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
          FROM jsonb_to_recordset(${p.changedEntries}::jsonb) AS x(
               id text, "outletKey" text, "outletCode" text, "outletId" text, "partnerId" text, name text, "tierId" text, "zoneName" text,
               "zoneKey" text, state text, email text, cases numeric, "spinsTotal" int, "winChanceBp" int, "employeeCode" text,
               "salesUserId" text, "staffAccepted" boolean)
         WHERE e.id = x.id AND e."clientId" = ${clientId} AND e."campaignId" = ${campaignId}`;
      if (n !== p.changedCount) throw new Error(`Spin list upload: expected to update ${p.changedCount} entries, updated ${n}`);
    }

    await tx.$executeRaw`
      INSERT INTO spin_changes (id, "clientId", "campaignId", action, "entityType", "entityId", before, after, "actorUserId", "actorRole", "createdAt")
      SELECT x.id, ${clientId}, ${campaignId}, 'LIST_UPLOAD', 'ENTRY', x."entityId", x.before, x.after, ${user.sub}, ${user.role}, clock_timestamp() AT TIME ZONE 'UTC'
        FROM jsonb_to_recordset(${p.changes}::jsonb) AS x(id text, "entityId" text, before jsonb, after jsonb)`;

    const accepted = warnings.map((w) => ({ ...w, acceptedById: user.sub, acceptedAt: new Date() }));
    await tx.$executeRaw`
      UPDATE spin_list_uploads
         SET rows = ${p.uploadRows}::jsonb, "pickerFilter" = ${options}::jsonb, warnings = ${JSON.stringify(warnings)}::jsonb, "acceptedWarnings" = ${JSON.stringify(accepted)}::jsonb,
             "createdCount" = ${p.createdCount}, "updatedCount" = ${p.updatedCount}, "rejectedCount" = ${p.rejectedCount}, "heldCount" = 0,
             status = 'CONFIRMED', "confirmedAt" = clock_timestamp() AT TIME ZONE 'UTC', "confirmedById" = ${user.sub}, "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
       WHERE id = ${uploadId} AND "clientId" = ${clientId}`;
    const { spinsMode } = read<UploadOptions>(u.pickerFilter);
    await recordChange(tx, user, campaignId, {
      action: 'LIST_UPLOAD',
      entityType: 'UPLOAD',
      entityId: uploadId,
      after: { source: u.source, fileName: u.fileName, spinsMode, created: p.createdCount, updated: p.updatedCount, rejected: p.rejectedCount },
    });
  }
}
