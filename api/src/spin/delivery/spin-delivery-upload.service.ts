/**
 * Spin-the-Wheel — many parcels or outcomes by Excel (SPIN-WHEEL-MODULE-PLAN.md §15): download, preview, confirm.
 *
 * Confirm saves one claim at a time through SpinDeliveryService, each under its own locks and only if the claim is still as the
 * preview saw it. Every saved claim carries a key made of the upload and the claim, written in the same transaction. So a
 * second press, a second window or a crash can never save a row twice: the row is found saved and counted as such.
 *
 * One call works for at most `batchMs`, then answers SAVING with the rows still to do; the screen simply confirms again.
 * Outlet messages are sent while the rows are saved and until the time is up, never after the answer: Cloud Run may pause the
 * server then. The rest stay QUEUED for the messenger's own sweep. So does a message that cannot go out yet, because the template
 * or WhatsApp is not set up: that is the messenger's rule (`canSendNow`), and it is asked again each time an upload is shown.
 */
import { ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, SpinDispatch, SpinListUpload } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { applyChanges, countUnchosenByTier, entryMobile, readDbClock, SPIN_ENTRY_LINKS, SpinBusyError, textKeyOf, type ReservedChange } from '../core';
import { chunksOf } from '../list/spin-list.context';
import { cleanText } from '../list/spin-list.parse';
import { scrub, sha256 } from '../play/play-rules';
import { SpinMessengerService, WAITING } from '../play/spin-messenger.service';
import { gifsyClientOf, LONG_WORK, needsConfirmation, recordChange, refuseAll, spinRead, spinWrite, toJson, type Tx } from '../setup/spin-write';
import { DELIVERY_MAX_ROWS, onTheWayWorkbook, parseDeliveryFile, recipientKeys, rejectedWorkbook, toSendWorkbook, withoutRecipient, type DeliveryCells, type ParsedDeliveryRow, type RecipientKeys } from './delivery-files';
import { checkDispatch, checkOutcome, checkSameParcel } from './delivery-rules';
import type { DeliveryFileType, DeliveryRowStatus, DeliveryWarningCode, SpinDeliveryUploadQueryDto } from './dto/spin-delivery.dto';
import { SpinDeliveryService } from './spin-delivery.service';

/** SpinListUpload.pickerFilter of a delivery file. */
interface UploadOptions {
  type: DeliveryFileType;
  blankRows: number;
  ignoredColumns: string[];
  recipientMissing: boolean;
  /** Set by the first confirm. From then on it cannot be discarded. */
  startedAt?: string;
}
type LockedUpload = Pick<SpinListUpload, 'status' | 'pickerFilter' | 'rows' | 'fileName' | 'rowsInFile'>;
/** SpinListUpload.rows. */
interface StoredRow {
  rowNumber: number;
  claimId: string;
  winId: string | null;
  /** SpinWin.version the preview saw. */
  version: number;
  outletName: string | null;
  giftName: string | null;
  status: DeliveryRowStatus;
  reasons: string[];
  warnings: string[];
  courier: string | null;
  trackingNumber: string | null;
  on: string | null;
  outcome: 'DELIVERED' | 'FAILED' | null;
  note: string | null;
  /** READY, DISPATCH only: hash of the mobile the preview would send the parcel to. */
  mobileHash?: string;
  /** READY: why the outlet would never get a message. */
  messageProblem?: string | null;
  /** SAVED, but no message to the outlet was queued. */
  noMessage?: boolean;
  cells: DeliveryCells;
}
type RowResult = Pick<StoredRow, 'status' | 'reasons' | 'warnings' | 'noMessage'>;
export interface UploadWarning {
  code: DeliveryWarningCode;
  message: string;
  count: number;
}

const read = <T>(v: Prisma.JsonValue): T => v as unknown as T;
const rowsOf = (u: Pick<SpinListUpload, 'rows'>): StoredRow[] => read<StoredRow[]>(u.rows);
const optionsOf = (u: Pick<SpinListUpload, 'pickerFilter'>): UploadOptions => read<UploadOptions>(u.pickerFilter);
const keyOf = (uploadId: string, winId: string): string => `upload:${uploadId}:${winId}`;

/** The mobile a parcel would be recorded with now; also the one in the download. */
function recipientMobileOf(entry: Parameters<typeof entryMobile>[0] & { mobile: string }): string {
  const m = entryMobile(entry);
  return m.state === 'BLOCKED' ? entry.mobile : m.mobile;
}

const RECIPIENT_WORDS = { name: 'name', mobile: 'mobile number', address: 'address' } as const;
/** What the file says about the recipient that is no longer so. */
function recipientChanges(file: RecipientKeys, win: WinForRow): string[] {
  const now = recipientKeys(win.claimantName, recipientMobileOf(win.entry), [win.address, win.city, win.state, win.pincode]);
  return (Object.keys(RECIPIENT_WORDS) as (keyof RecipientKeys)[])
    .filter((k) => file[k] != null && file[k] !== now[k])
    .map((k) => `The recipient's ${RECIPIENT_WORDS[k]} in this file is not the one on the claim now. Check where the parcel really went.`);
}
/** Null = a message will be made. It may still have to wait for its set-up. */
function messageProblem(entry: Parameters<typeof entryMobile>[0]): string | null {
  const m = entryMobile(entry);
  return m.state === 'BLOCKED' ? `The outlet will get no message. ${m.reason}` : null;
}
/** Messages of one confirm that are sent at the same time. */
const SENDERS = 3;

const WARNING_TEXT: Record<DeliveryWarningCode, string> = {
  REPEAT_FILE: 'This exact file was already saved in this campaign.',
  ADDRESS_CHANGED: 'For some rows the name, mobile number or address in this file is not the one on the claim now. The parcel would be recorded with the details on the claim. Check where it really went.',
  ADDRESS_NOT_COMPARED:
    'This file does not have all the recipient columns of the download (name, mobile, address, city, state, pincode), so it could not be checked if any of them changed. The parcels would be recorded with the details on the claims now.',
};

const LATEST = { orderBy: { attemptNo: 'desc' }, take: 1 } as const;
const WIN_FOR_ROW = {
  id: true, version: true, tierId: true, prizeId: true, prizeName: true, claimStatus: true, fulfilmentStatus: true, wonAt: true,
  claimantName: true, address: true, city: true, state: true, pincode: true,
  entry: { include: SPIN_ENTRY_LINKS },
  dispatches: LATEST,
} satisfies Prisma.SpinWinSelect;
type WinForRow = Prisma.SpinWinGetPayload<{ select: typeof WIN_FOR_ROW }>;

@Injectable()
export class SpinDeliveryUploadService {
  private readonly logger = new Logger(SpinDeliveryUploadService.name);
  /** Well below the 100 seconds after which the site's edge gives up on a request. */
  batchMs = 40_000;
  /** How often a running confirm notes its results, so the screen can show how far it is. */
  keepMs = 4_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: SpinDeliveryService,
    private readonly messenger: SpinMessengerService,
  ) {}

  private async campaign(db: Pick<Tx, 'spinCampaign'>, clientId: string, id: string) {
    const c = await db.spinCampaign.findFirst({ where: { id, clientId } });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  // ── Downloads ───────────────────────────────────────────────────────────────────────────────

  async toSendFile(user: JwtPayload, campaignId: string): Promise<{ buffer: Buffer; filename: string }> {
    const clientId = gifsyClientOf(user);
    const { c, wins } = await spinRead(this.prisma, clientId, async (tx) => ({
      c: await this.campaign(tx, clientId, campaignId),
      wins: await tx.spinWin.findMany({
        where: { clientId, campaignId, claimStatus: 'CHECKED', fulfilmentStatus: { in: ['NOT_SENT', 'FAILED'] } },
        include: { entry: { include: SPIN_ENTRY_LINKS }, dispatches: LATEST },
        orderBy: [{ checkedAt: 'asc' }, { id: 'asc' }],
      }),
    }));
    // View TO_SEND: a failed parcel only once it is known what became of it.
    const waiting = wins.filter((w) => w.fulfilmentStatus === 'NOT_SENT' || w.dispatches[0]?.failedParcel != null);
    if (!waiting.length) {
      refuseAll([
        wins.length
          ? 'No gift can be sent now, so there is no file. For each failed parcel, first record if it came back or is lost.'
          : 'No gift is waiting to be sent, so there is no file. A gift can be sent once its claim is checked.',
      ]);
    }
    const rows = waiting.slice(0, DELIVERY_MAX_ROWS).map((w) => {
      return {
        claimId: w.id,
        outletCode: w.entry.outletCode,
        outletName: w.entry.name,
        tier: w.tierName,
        zone: w.zoneName,
        gift: w.prizeName ?? '',
        recipientName: w.claimantName ?? '',
        recipientMobile: recipientMobileOf(w.entry),
        address: w.address ?? '',
        city: w.city,
        state: w.state,
        pincode: w.pincode,
        lastParcel: w.dispatches[0]?.failedParcel ?? null,
      };
    });
    return { buffer: toSendWorkbook(rows, waiting.length), filename: `wheel-gifts-to-send-${c.code}.xlsx` };
  }

  async onTheWayFile(user: JwtPayload, campaignId: string): Promise<{ buffer: Buffer; filename: string }> {
    const clientId = gifsyClientOf(user);
    const where = { clientId, campaignId, outcome: null } satisfies Prisma.SpinDispatchWhereInput;
    const { c, total, parcels } = await spinRead(this.prisma, clientId, async (tx) => ({
      c: await this.campaign(tx, clientId, campaignId),
      total: await tx.spinDispatch.count({ where }),
      parcels: await tx.spinDispatch.findMany({
        where,
        include: { win: { select: { prizeName: true, entry: { select: { name: true, outletCode: true } } } } },
        orderBy: [{ dispatchedAt: 'asc' }, { id: 'asc' }],
        take: DELIVERY_MAX_ROWS,
      }),
    }));
    if (!total) refuseAll(['No parcel is on its way, so there is no file.']);
    const rows = parcels.map((p) => ({
      claimId: p.winId,
      outletCode: p.win.entry.outletCode,
      outletName: p.win.entry.name,
      gift: p.win.prizeName ?? '',
      recipientName: p.recipientName,
      recipientMobile: p.recipientMobile,
      city: p.recipientCity,
      attemptNo: p.attemptNo,
      courier: p.courier,
      tracking: p.trackingNumber,
      dispatchedAt: p.dispatchedAt,
    }));
    return { buffer: onTheWayWorkbook(rows, total), filename: `wheel-gifts-on-the-way-${c.code}.xlsx` };
  }

  async rejectedFile(user: JwtPayload, campaignId: string, id: string): Promise<{ buffer: Buffer; filename: string }> {
    const u = await this.upload(gifsyClientOf(user), campaignId, id);
    if (u.status === 'DISCARDED') refuseAll(['This upload was discarded, so the cells of its rows are no longer kept. Correct your own file and upload it again.']);
    const rows = rowsOf(u).filter((r) => r.status === 'REJECTED' || r.status === 'NOT_SAVED');
    if (!rows.length) refuseAll(['This upload has no rejected rows.']);
    const { type } = optionsOf(u);
    return { buffer: rejectedWorkbook(type, rows), filename: `wheel-${type === 'DISPATCH' ? 'gifts-sent' : 'outcomes'}-rejected.xlsx` };
  }

  // ── Preview ─────────────────────────────────────────────────────────────────────────────────

  async preview(user: JwtPayload, campaignId: string, type: DeliveryFileType, file: Express.Multer.File | undefined) {
    const clientId = gifsyClientOf(user);
    if (!file?.buffer?.length) refuseAll(['Choose an Excel file to upload.']);
    await this.campaign(this.prisma, clientId, campaignId);
    const p = parseDeliveryFile(type, file.buffer);
    if (p.fileError) refuseAll([p.fileError]);
    const rows = await spinRead(this.prisma, clientId, (tx) => this.check(tx, clientId, campaignId, type, p.rows));
    const count = (s: DeliveryRowStatus) => rows.filter((r) => r.status === s).length;
    const options: UploadOptions = { type, blankRows: p.blankRows, ignoredColumns: p.ignoredColumns, recipientMissing: p.recipientMissing };
    const u = await spinWrite(
      this.prisma,
      clientId,
      (tx) =>
        tx.spinListUpload.create({
          data: {
            clientId,
            campaignId,
            kind: 'DISPATCH',
            fileName: cleanText(file.originalname).slice(0, 200) || null,
            fileSha256: p.sha256,
            pickerFilter: toJson(options),
            rowsInFile: p.rowsInFile,
            rejectedCount: count('REJECTED'),
            rows: toJson(rows),
            uploadedById: user.sub,
          },
        }),
      LONG_WORK,
    );
    return this.view(u);
  }

  /** What each row would do now, decided by the rules the confirm uses. */
  private async check(tx: Tx, clientId: string, campaignId: string, type: DeliveryFileType, parsed: ParsedDeliveryRow[]): Promise<StoredRow[]> {
    const campaign = await this.campaign(tx, clientId, campaignId);
    const now = await readDbClock(tx);
    const wins = new Map<string, WinForRow>();
    for (const ids of chunksOf([...new Set(parsed.map((r) => r.claimId).filter(Boolean))])) {
      for (const w of await tx.spinWin.findMany({ where: { id: { in: ids }, clientId, campaignId }, select: WIN_FOR_ROW })) wins.set(w.id, w);
    }
    // Lowered row by row, so two lost parcels cannot both be promised the last unit.
    let prizes = type === 'DISPATCH' ? await tx.spinPrize.findMany({ where: { clientId, campaignId }, select: { id: true, tierId: true, stock: true, reserved: true, retiredAt: true } }) : [];
    const unchosen = type === 'DISPATCH' ? await countUnchosenByTier(tx, { clientId, campaignId, now }) : new Map<string, number>();
    const rowNumbers = new Map<string, number[]>();
    for (const r of parsed) if (!r.notFilled && r.claimId) rowNumbers.set(r.claimId, [...(rowNumbers.get(r.claimId) ?? []), r.rowNumber]);

    return parsed.map((r): StoredRow => {
      const win = wins.get(r.claimId);
      const parcel: SpinDispatch | null = win?.dispatches[0] ?? null;
      const row: StoredRow = {
        rowNumber: r.rowNumber,
        claimId: r.claimId,
        winId: win?.id ?? null,
        version: win?.version ?? 0,
        outletName: win?.entry.name ?? (r.outletName || null),
        giftName: win?.prizeName ?? null,
        status: 'NOT_FILLED',
        reasons: [],
        warnings: [],
        courier: type === 'DISPATCH' ? r.courier : (parcel?.courier ?? null),
        trackingNumber: type === 'DISPATCH' ? r.tracking : (parcel?.trackingNumber ?? null),
        on: r.on,
        outcome: r.outcome,
        note: r.note,
        cells: r.cells,
      };
      if (r.notFilled) return { ...row, cells: withoutRecipient(r.cells) };

      if (win && type === 'DISPATCH') row.messageProblem = messageProblem(win.entry);
      const reasons = [...r.reasons];
      const same = rowNumbers.get(r.claimId) ?? [];
      if (same.length > 1) reasons.push(`This Claim ID is on rows ${same.slice(0, 5).join(', ')}${same.length > 5 ? ' and more' : ''}. Keep one.`);
      if (!win) {
        if (r.claimId) reasons.push('No claim of this campaign has this Claim ID.');
        return { ...row, status: 'REJECTED', reasons };
      }
      if (textKeyOf(r.outletName) !== textKeyOf(win.entry.name)) {
        // Do not judge another outlet's claim by this row.
        reasons.push(`The Claim ID belongs to outlet "${win.entry.name}", but the file says "${r.outletName}".`);
        return { ...row, status: 'REJECTED', reasons };
      }
      if (type === 'OUTCOME' && parcel) reasons.push(...checkSameParcel(r, parcel));
      if (r.on && !reasons.length) {
        const check =
          type === 'DISPATCH'
            ? checkDispatch({ win, latest: parcel, taxRecorded: campaign.taxRecordedAt != null, courier: r.courier ?? '', on: r.on, now, prizes: prizes.filter((p) => p.tierId === win.tierId), unchosen: unchosen.get(win.tierId) ?? 0 })
            : checkOutcome({ win, latest: parcel, outcome: r.outcome!, on: r.on, note: r.note, now });
        if (!check.ok) reasons.push(...check.reasons);
        else if ('changes' in check) prizes = applyChanges(prizes, check.changes as ReservedChange[]);
      }
      if (reasons.length) return { ...row, status: 'REJECTED', reasons };
      if (type === 'OUTCOME') return { ...row, status: 'READY' };
      return { ...row, status: 'READY', warnings: recipientChanges(r.recipient, win), mobileHash: sha256(recipientMobileOf(win.entry)) };
    });
  }

  // ── Reading an upload ───────────────────────────────────────────────────────────────────────

  private async upload(clientId: string, campaignId: string, id: string): Promise<SpinListUpload> {
    const u = await this.prisma.spinListUpload.findFirst({ where: { id, clientId, campaignId, kind: 'DISPATCH' } });
    if (!u) throw new NotFoundException('Upload not found.');
    return u;
  }

  private async warningsOf(u: SpinListUpload): Promise<UploadWarning[]> {
    // Only what still lies ahead needs a decision.
    if (u.status !== 'PREVIEWED' || optionsOf(u).startedAt) return [];
    const twins = await this.prisma.spinListUpload.findMany({
      where: { clientId: u.clientId, campaignId: u.campaignId, kind: 'DISPATCH', fileSha256: u.fileSha256, id: { not: u.id }, status: { in: ['PREVIEWED', 'CONFIRMED'] } },
      select: { status: true, pickerFilter: true },
    });
    const ready = rowsOf(u).filter((r) => r.status === 'READY');
    const counts: Record<DeliveryWarningCode, number> = {
      REPEAT_FILE: twins.filter((t) => t.status === 'CONFIRMED' || optionsOf(t).startedAt).length,
      ADDRESS_CHANGED: ready.filter((r) => r.warnings.length > 0).length,
      ADDRESS_NOT_COMPARED: optionsOf(u).recipientMissing ? ready.length : 0,
    };
    return (Object.keys(counts) as DeliveryWarningCode[]).filter((code) => counts[code] > 0).map((code) => ({ code, message: WARNING_TEXT[code], count: counts[code] }));
  }

  /**
   * The rows whose message cannot go out now, and why. Read now, never stored. READY: until the set-up is there. SAVED: also
   * while the messenger pauses because sending keeps failing.
   */
  private async heldRows(u: SpinListUpload, rows: StoredRow[]): Promise<{ rows: Set<number>; reason: string | null; one: string | null }> {
    const none = { rows: new Set<number>(), reason: null, one: null };
    if (optionsOf(u).type !== 'DISPATCH' || u.status === 'DISCARDED') return none;
    const campaign = await this.campaign(this.prisma, u.clientId, u.campaignId);
    const some = (n: number) => [{ kind: 'DISPATCHED' as const, n }];
    const { leftReason: one } = await this.messenger.whyLeft(campaign, some(1));
    if (!one) return none;
    const notSetUp = this.messenger.canSendNow(campaign, some(1)).leftReason != null;
    const parcels = await this.prisma.spinDispatch.findMany({ where: { uploadId: u.id, clientId: u.clientId, campaignId: u.campaignId }, select: { id: true, winId: true } });
    const winOf = new Map(parcels.map((p) => [p.id, p.winId]));
    const waiting = parcels.length
      ? await this.prisma.spinMessage.findMany({ where: { clientId: u.clientId, campaignId: u.campaignId, ...WAITING, kind: 'DISPATCHED' }, select: { bodyVarsRef: true } })
      : [];
    const wins = new Set(waiting.map((m) => winOf.get(read<{ dispatchId?: string }>(m.bodyVarsRef).dispatchId ?? '')));
    const held = rows.filter((r) => (r.status === 'READY' ? notSetUp && !r.messageProblem : r.status === 'SAVED' && wins.has(r.winId!)));
    if (!held.length) return none;
    return { rows: new Set(held.map((r) => r.rowNumber)), reason: (await this.messenger.whyLeft(campaign, some(held.length))).leftReason, one };
  }

  private async view(u: SpinListUpload, q: SpinDeliveryUploadQueryDto = {}) {
    const o = optionsOf(u);
    const rows = rowsOf(u);
    const counts: Record<DeliveryRowStatus, number> = { READY: 0, NOT_FILLED: 0, REJECTED: 0, SAVED: 0, NOT_SAVED: 0 };
    for (const r of rows) counts[r.status]++;
    const held = await this.heldRows(u, rows);
    const heldNow = (s: DeliveryRowStatus) => rows.filter((r) => r.status === s && held.rows.has(r.rowNumber)).length;
    const open = u.status === 'PREVIEWED';
    const shown = rows.filter((r) => !q.status || r.status === q.status);
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;
    return {
      id: u.id,
      type: o.type,
      fileName: u.fileName,
      status: open && o.startedAt ? ('SAVING' as const) : u.status,
      rowsInFile: u.rowsInFile,
      blankRows: o.blankRows,
      ignoredColumns: o.ignoredColumns,
      counts,
      remaining: open ? counts.READY : 0,
      readyWithoutMessage: rows.filter((r) => r.status === 'READY' && r.messageProblem).length,
      savedWithoutMessage: rows.filter((r) => r.status === 'SAVED' && r.noMessage).length,
      readyMessagesHeld: heldNow('READY'),
      messagesHeld: heldNow('SAVED'),
      messagesHeldReason: held.reason,
      warnings: await this.warningsOf(u),
      canConfirm: open && (counts.READY > 0 || o.startedAt != null),
      canDiscard: open && !o.startedAt,
      createdAt: u.createdAt,
      confirmedAt: u.confirmedAt,
      rows: shown.slice((page - 1) * pageSize, page * pageSize).map(({ version: _version, cells: _cells, noMessage: _noMessage, messageProblem: problem, mobileHash: _mobileHash, ...r }) => ({
        ...r,
        warnings: [...r.warnings, ...(r.status === 'READY' && problem ? [problem] : []), ...(held.rows.has(r.rowNumber) ? [`The message to the outlet ${r.status === 'SAVED' ? 'waits' : 'will wait'}. ${held.one}`] : [])],
      })),
      page,
      pageSize,
      total: shown.length,
    };
  }

  async get(user: JwtPayload, campaignId: string, id: string, q: SpinDeliveryUploadQueryDto = {}) {
    return this.view(await this.upload(gifsyClientOf(user), campaignId, id), q);
  }

  async list(user: JwtPayload, campaignId: string) {
    const clientId = gifsyClientOf(user);
    this.messenger.sweep('if due');
    await this.campaign(this.prisma, clientId, campaignId);
    const found = await this.prisma.spinListUpload.findMany({
      where: { clientId, campaignId, kind: 'DISPATCH' },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { id: true, fileName: true, status: true, pickerFilter: true, rowsInFile: true, createdCount: true, rejectedCount: true, uploadedById: true, createdAt: true, confirmedAt: true },
    });
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(found.map((u) => u.uploadedById))] } }, select: { id: true, name: true } });
    const nameOf = new Map(users.map((x) => [x.id, x.name]));
    return {
      items: found.map(({ pickerFilter, createdCount, rejectedCount, uploadedById, status, ...u }) => {
        const o = optionsOf({ pickerFilter });
        return { ...u, type: o.type, status: status === 'PREVIEWED' && o.startedAt ? 'SAVING' : status, saved: createdCount, rejected: rejectedCount, uploadedByName: nameOf.get(uploadedById) ?? null };
      }),
    };
  }

  // ── Discard and confirm ─────────────────────────────────────────────────────────────────────

  /** The upload row, locked, so a discard and a first confirm cannot both win. */
  private async lockUpload(tx: Tx, clientId: string, campaignId: string, id: string): Promise<LockedUpload> {
    const [u] = await tx.$queryRaw<LockedUpload[]>`
      SELECT status, "pickerFilter", rows, "fileName", "rowsInFile" FROM spin_list_uploads
       WHERE id = ${id} AND "clientId" = ${clientId} AND "campaignId" = ${campaignId} AND kind = 'DISPATCH' FOR UPDATE`;
    if (!u) throw new NotFoundException('Upload not found.');
    return u;
  }

  async discard(user: JwtPayload, campaignId: string, id: string) {
    const clientId = gifsyClientOf(user);
    await spinWrite(this.prisma, clientId, async (tx) => {
      const u = await this.lockUpload(tx, clientId, campaignId, id);
      if (u.status === 'DISCARDED') return;
      if (u.status === 'CONFIRMED' || optionsOf(u).startedAt) throw new ConflictException('This upload has already been saved, or is being saved.');
      // Only the rejected file needs the cells. They hold names, mobiles and addresses, so they go.
      const rows = rowsOf(u).map((r) => ({ ...r, cells: {}, mobileHash: undefined }));
      await tx.spinListUpload.update({ where: { id }, data: { status: 'DISCARDED', rows: toJson(rows) } });
      await recordChange(tx, user, campaignId, {
        action: 'UPLOAD_DISCARD',
        entityType: 'UPLOAD',
        entityId: id,
        after: { uploadType: optionsOf(u).type, fileName: u.fileName, rowsInFile: u.rowsInFile },
      });
    });
    return this.get(user, campaignId, id);
  }

  async confirm(user: JwtPayload, campaignId: string, id: string, accepted: readonly DeliveryWarningCode[]) {
    const clientId = gifsyClientOf(user);
    const u = await this.upload(clientId, campaignId, id);
    if (u.status === 'CONFIRMED') return this.view(u);
    if (u.status === 'DISCARDED') throw new ConflictException('This upload was discarded. Upload the file again.');
    if (!optionsOf(u).startedAt) {
      if (!rowsOf(u).some((r) => r.status === 'READY')) refuseAll(['No row of this upload can be saved.']);
      const warnings = await this.warningsOf(u);
      const open = warnings.filter((w) => !accepted.includes(w.code));
      if (open.length) needsConfirmation(open.map((w) => w.message).join(' '), 'acceptWarnings', { warnings: open });
      await this.start(user, u, warnings);
    }

    const done = new Map<number, RowResult>();
    const until = Date.now() + this.batchMs;
    let kept = Date.now();
    const messages = this.sender(until);
    try {
      for (const row of rowsOf(u)) {
        if (row.status !== 'READY') continue;
        if (done.size > 0 && Date.now() >= until) break;
        const result = await this.saveRow(user, campaignId, id, optionsOf(u).type, row, messages);
        // Too busy, or nobody knows: the next confirm tries this row again.
        if (!result) break;
        done.set(row.rowNumber, result);
        if (Date.now() - kept < this.keepMs) continue;
        // Only for the screen: the note after the loop holds everything, and its failure is not hidden.
        await this.keepResults(user, campaignId, id, done).catch((e) => this.logger.warn(`Wheel upload ${id}: progress not noted: ${scrub(e)}`));
        kept = Date.now();
      }
      await this.keepResults(user, campaignId, id, done);
    } finally {
      // Also after an unexpected fault: what was saved so far has its message waiting.
      await messages.finish();
    }
    return this.get(user, campaignId, id);
  }

  private async start(user: JwtPayload, u: SpinListUpload, warnings: UploadWarning[]): Promise<void> {
    const { clientId, campaignId, id } = u;
    await spinWrite(this.prisma, clientId, async (tx) => {
      const now = await this.lockUpload(tx, clientId, campaignId, id);
      if (now.status === 'DISCARDED') throw new ConflictException('This upload was discarded. Upload the file again.');
      if (now.status !== 'PREVIEWED' || optionsOf(now).startedAt) return;
      const at = new Date().toISOString();
      await tx.spinListUpload.update({
        where: { id },
        data: { pickerFilter: toJson({ ...optionsOf(now), startedAt: at }), warnings: toJson(warnings), acceptedWarnings: toJson(warnings.map((w) => ({ ...w, acceptedById: user.sub, acceptedAt: at }))) },
      });
    });
  }

  /** Null = leave the row for the next confirm. */
  private async saveRow(user: JwtPayload, campaignId: string, uploadId: string, type: DeliveryFileType, row: StoredRow, messages: { add(id: string): void }): Promise<RowResult | null> {
    const winId = row.winId!;
    const { version, on } = row as StoredRow & { on: string };
    const requestKey = keyOf(uploadId, winId);
    try {
      if (type === 'DISPATCH') {
        const saved = await this.delivery.saveDispatch(user, campaignId, winId, { version, requestKey, courier: row.courier!, trackingNumber: row.trackingNumber, on, uploadId, mobileHash: row.mobileHash });
        if (saved.messageId) messages.add(saved.messageId);
        return { status: 'SAVED', reasons: [], warnings: [...row.warnings, ...saved.warnings], noMessage: !saved.messageId };
      }
      await this.delivery.saveOutcome(user, campaignId, winId, { version, requestKey, outcome: row.outcome!, on, note: row.note, proofKeys: [], uploadId });
      return { status: 'SAVED', reasons: [], warnings: row.warnings };
    } catch (e) {
      if (e instanceof SpinBusyError) return null;
      const notSaved = (...reasons: string[]) => ({ status: 'NOT_SAVED' as const, reasons, warnings: [] });
      if (e instanceof HttpException) {
        const body = e.getResponse() as { message?: string; details?: { code?: string; reasons?: string[] } };
        if (body.details?.code === 'STALE') return notSaved('Not saved: this claim changed after the preview. Check it, then upload this row again.');
        return notSaved(...(body.details?.reasons ?? [body.message ?? 'This row could not be saved.']));
      }
      // One odd row must not stop the others. If even this read fails, the database is away: the error leaves, and confirm can be repeated.
      this.logger.error(`Wheel upload ${uploadId}, row ${row.rowNumber}: ${scrub(e)}`);
      const saved =
        type === 'DISPATCH'
          ? await this.prisma.spinDispatch.count({ where: { winId, requestKey } })
          : await this.prisma.spinChange.count({ where: { campaignId, requestKey } });
      // Saved after all: the next confirm finds it, with its message.
      return saved ? null : notSaved('Not saved because of a technical problem. Upload this row again.');
    }
  }

  /** Two windows may finish at once: a row already decided stays, except that SAVED always wins. */
  private async keepResults(user: JwtPayload, campaignId: string, id: string, done: Map<number, RowResult>): Promise<void> {
    const clientId = gifsyClientOf(user);
    await spinWrite(
      this.prisma,
      clientId,
      async (tx) => {
        const u = await this.lockUpload(tx, clientId, campaignId, id);
        const rows = rowsOf(u).map((r) => {
          const d = done.get(r.rowNumber);
          if (!d || (r.status !== 'READY' && d.status !== 'SAVED')) return r;
          return { ...r, ...d, mobileHash: undefined, cells: d.status === 'SAVED' ? withoutRecipient(r.cells) : r.cells };
        });
        const count = (...s: DeliveryRowStatus[]) => rows.filter((r) => s.includes(r.status)).length;
        const finished = u.status === 'PREVIEWED' && count('READY') === 0;
        await tx.spinListUpload.update({
          where: { id },
          data: {
            rows: toJson(rows),
            createdCount: count('SAVED'),
            rejectedCount: count('REJECTED', 'NOT_SAVED'),
            ...(finished ? { status: 'CONFIRMED' as const, confirmedAt: await readDbClock(tx), confirmedById: user.sub } : {}),
          },
        });
      },
      LONG_WORK,
    );
  }

  /**
   * Sends a few at a time and starts none after `until`. `finish` waits for those already started, so none is cut off half-way.
   * `deliver` never throws and records every outcome on its row.
   */
  private sender(until: number) {
    const waiting: string[] = [];
    const running = new Set<Promise<void>>();
    const next = (): void => {
      while (waiting.length && running.size < SENDERS && Date.now() < until) {
        const one = this.messenger.deliver(waiting.shift()!).finally(() => {
          running.delete(one);
          next();
        });
        running.add(one);
      }
    };
    return {
      add: (id: string): void => {
        waiting.push(id);
        next();
      },
      finish: async (): Promise<void> => {
        while (running.size) await Promise.race(running);
      },
    };
  }
}
