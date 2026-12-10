/**
 * Scratch cards — the 194R recorder (WP-B5b; SCRATCH-CARD-MODULE-DESIGN.md §6A, §11 OQ-18 / OQ-20). TENANT-SCOPED
 * (tenant = the campaign's clientId, which B2 loaded by (id, JWT clientId)). The real {@link ScratchPayoutHook}:
 *
 *  - onPaid       (inside each payout-import PART transaction) — one OffPortalPayment per newly PAID card, in ONE
 *                 OffPortalPaymentUpload per result FILE (the first part with paid cards creates it; later parts and a
 *                 later re-upload of the same file append to it: recordedCount / totalPaise / acknowledged incremented
 *                 under the register lock, one OFF_PORTAL_PAYMENT_UPLOAD audit row per part), shaped exactly like the register's own upload rows (§6A.3) but with
 *                 `tdsMethodology = NULL` ("TDS method not yet recorded" — the DB CHECK allows it only for 194R +
 *                 INCENTIVE + CASH). Payee / PAN resolved like the register's upload (§6A.2, shared
 *                 `resolvePortalOutlets`). Then card.offPortalPaymentId + tdsRecordedAt (conditional), ScratchTdsEvent
 *                 RECORDED, AuditLog. Any failure throws ⇒ that PART rolls back (never a PAID card without its row).
 *  - onBankReturn (same transaction) — PAID → FAILED: the register's own void (`voidOffPortalPaymentTx`, reason
 *                 "Scratch bank return: <card> · <reason>", `alreadyVoidedOk` + one prefetched FY-deduction read for the
 *                 batch). Already voided in the register (M8) = done, never blocks: ALREADY_VOIDED + the M8 wording.
 *                 Card: tdsVoidedAt set, offPortalPaymentId cleared (old id kept on the event + AuditLog).
 *  - previewNotes — the §6A.6 headline ("194R: N prizes (₹X) will be recorded …; M register rows will be voided; K already
 *                 voided"), PAN split, the "checks not run" statement, M8 lines, and a refusal warning for ambiguous codes.
 *  - afterCommit  — invalidateOffPortalPresence(clientId) (the payout statement's per-process presence cache).
 *
 * Idempotency (§6A.5): B2's PAID update is conditional (`EXPORTED` / FAILED-correction, `offPortalPaymentId IS NULL`);
 * this recorder's card update is conditional again (`PAID`, `offPortalPaymentId IS NULL`); the partial unique on
 * scratch_cards.off_portal_payment_id; a backstop refusal when a LIVE scratch register row already carries the card
 * number; a card the same file already changed is "already done" in B2 (per-row idempotency, one import at a time).
 * Every refusal that names a card throws {@link ScratchPartProblemError} with `{cardNumber, reason}` per problem card
 * (owner 2026-12-03, Q6 — the import's error report names the exact row / outlet to fix). Concurrency with the register's own upload: the same per-client advisory
 * lock (`off-portal-payments:<clientId>`) — lock order scratch payouts lock → redemptions → register lock; the register
 * takes only its own lock ⇒ no cycle.
 */
import { ConflictException, HttpStatus, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { istDayStartInstant } from '../../tds/tds.helpers';
import {
  prefetchVoidTdsDeductions,
  resolvePortalOutlets,
  voidOffPortalPaymentTx,
} from '../../off-portal-payments/off-portal-payments.service';
import { invalidateOffPortalPresence } from '../../off-portal-payments/off-portal-presence';
import {
  ScratchPartProblemError,
  ScratchPayoutHook,
  type ScratchPaidCard,
  type ScratchPaidHookResult,
  type ScratchPayoutHookContext,
  type ScratchPayoutPreviewInput,
  type ScratchReturnHookResult,
  type ScratchReturnedCard,
} from '../payouts/scratch-payout-hook';
import {
  SCRATCH_CHECKS_NOT_RUN_NOTE,
  SCRATCH_ROW_FLAGS,
  alreadyVoidedText,
  noRowToVoidText,
  panSummaryText,
  previewHeadline,
  resolveScratchPayee,
  scratchNarration,
  scratchUploadFileName,
  type ScratchPayeeResolution,
} from './scratch-tds.rules';
import { noIdTdsRef } from '../outlets/outlet-mapping';

type Tx = Prisma.TransactionClient;
const CHUNK = 1_000;
/** M8 lines listed one by one in a preview / result; the rest are counted. */
const M8_LIST_MAX = 50;

const chunks = <T>(xs: T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

/** The register's per-client advisory lock (off-portal-payments.service.ts confirm) — serialises with its uploads. */
export const registerLockKey = (clientId: string) => `off-portal-payments:${clientId}`;

interface CardRow {
  id: string;
  cardNumber: string;
  payoutStatus: string;
  offPortalPaymentId: string | null;
  outletCode: string;
  outletCodeKey: string;
  outletName: string | null;
  outletMobile: string;
}

/** Who voided a register row, in the payouts service's own naming rule (this tenant's users or Gifsy admins only). */
async function nameOf(db: Tx, clientId: string, ids: (string | null)[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter((x): x is string => !!x))];
  if (!uniq.length) return new Map();
  const users = await db.user.findMany({
    where: { id: { in: uniq }, OR: [{ clientId }, { role: 'GIFSY_ADMIN' }] },
    select: { id: true, name: true, clientId: true },
  });
  return new Map(users.map((u) => [u.id, u.clientId === clientId ? u.name || 'Head office' : `Gifsy (${u.name || 'admin'})`]));
}

function listM8(lines: string[]): string[] {
  if (lines.length <= M8_LIST_MAX) return lines;
  return [...lines.slice(0, M8_LIST_MAX), `… and ${lines.length - M8_LIST_MAX} more 194R rows already voided in the register — nothing more to void for them.`];
}

@Injectable()
export class ScratchOffPortalRecorder extends ScratchPayoutHook {
  // ── preview ─────────────────────────────────────────────────────────────────────────────────────────────────────

  async previewNotes(dbIn: unknown, input: ScratchPayoutPreviewInput): Promise<string[]> {
    const db = dbIn as Tx;
    const { clientId } = input;
    const notes: string[] = [];
    if (!input.paid.length && !input.returned.length) return notes; // only failures / no-ops — nothing for 194R
    const paidPaise = input.paid.reduce((s, p) => s + p.amountPaise, 0n);

    // Returned cards: which register rows are still live (to void) and which an admin already voided (M8).
    const withRow = input.returned.filter((r) => r.offPortalPaymentId);
    const noRow = input.returned.length - withRow.length;
    const regRows = new Map<string, { voidedAt: Date | null; voidedById: string | null; voidReason: string | null }>();
    for (const part of chunks(withRow.map((r) => r.offPortalPaymentId!))) {
      const rows = await db.offPortalPayment.findMany({
        where: { clientId, id: { in: part } },
        select: { id: true, voidedAt: true, voidedById: true, voidReason: true },
      });
      for (const r of rows) regRows.set(r.id, r);
    }
    const already = withRow.filter((r) => regRows.get(r.offPortalPaymentId!)?.voidedAt);
    notes.push(previewHeadline({ paid: input.paid.length, paidPaise, toVoid: withRow.length - already.length, alreadyVoided: already.length }));

    if (input.paid.length) {
      const cards = await this.cards(db, clientId, input.paid.map((p) => p.cardId));
      const res = await this.resolve(db, clientId, [...cards.values()]);
      if (res.ambiguous.length) {
        notes.push(
          `Applying will be REFUSED for the part holding these cards — its rows would not be applied: ${res.ambiguous.join('; ')}. (194R rows are recorded under one portal outlet per Outlet ID.)`,
        );
      } else {
        const all = [...res.byCard.values()];
        notes.push(
          panSummaryText({
            withPan: all.filter((x) => x.panNumber).length,
            noPan: all.filter((x) => !x.panNumber).length,
            notOnPortal: all.filter((x) => !x.onPortal).length,
          }),
        );
      }
      notes.push(SCRATCH_CHECKS_NOT_RUN_NOTE);
    }
    if (already.length) {
      const cards = await db.scratchCard.findMany({ where: { clientId, id: { in: already.map((a) => a.cardId) } }, select: { id: true, cardNumber: true } });
      const num = new Map(cards.map((c) => [c.id, c.cardNumber]));
      const names = await nameOf(db, clientId, already.map((a) => regRows.get(a.offPortalPaymentId!)!.voidedById));
      notes.push(
        ...listM8(
          already.map((a) => {
            const r = regRows.get(a.offPortalPaymentId!)!;
            return alreadyVoidedText(num.get(a.cardId) ?? a.cardId, { voidedAt: r.voidedAt!, by: r.voidedById ? (names.get(r.voidedById) ?? 'Unknown person') : 'Unknown person', reason: r.voidReason });
          }),
        ),
      );
    }
    if (noRow) notes.push(noRowToVoidText(noRow));
    return notes;
  }

  // ── PAID → record ───────────────────────────────────────────────────────────────────────────────────────────────

  async onPaid(ctx: ScratchPayoutHookContext, paid: ScratchPaidCard[]): Promise<ScratchPaidHookResult> {
    if (!paid.length) return { offPortalUploadId: ctx.offPortalUploadId, recorded: { cards: 0, paise: 0n }, notes: [] };
    const { tx, clientId, actorUserId } = ctx;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${registerLockKey(clientId)}))`;

    const cards = await this.cards(tx, clientId, paid.map((p) => p.cardId));
    const notReady = paid.filter((p) => {
      const c = cards.get(p.cardId);
      return !c || c.payoutStatus !== 'PAID' || c.offPortalPaymentId;
    });
    if (notReady.length) {
      throw new ScratchPartProblemError(
        `194R could not be recorded: ${notReady.length} card(s) are not paid-and-unrecorded (${notReady.slice(0, 10).map((p) => p.cardNumber).join(', ')}) — nothing in this part was applied. Preview the file again.`,
        notReady.map((p) => ({ cardNumber: p.cardNumber, reason: '194R: the card is not paid-and-unrecorded any more (it changed since the preview) — preview the file again.' })),
      );
    }
    const res = await this.resolve(tx, clientId, [...cards.values()]);
    if (res.ambiguous.length) {
      const byId = new Map(paid.map((p) => [p.cardId, p]));
      throw new ScratchPartProblemError(
        `194R could not be recorded — ${res.ambiguous.join('; ')}. Nothing in this part was applied.`,
        [...res.ambiguousCards.entries()].map(([cardId, why]) => ({ cardNumber: byId.get(cardId)?.cardNumber ?? cards.get(cardId)?.cardNumber ?? cardId, reason: `194R: ${why}.` })),
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // Backstop (§6A.5 #2): a LIVE scratch register row already carrying one of these card numbers.
    const numbers = paid.map((p) => p.cardNumber);
    for (const part of chunks(numbers)) {
      const live = await tx.$queryRaw<{ card: string }[]>`
        SELECT split_part(narration, ' ', 2) AS card FROM off_portal_payments
        WHERE "clientId" = ${clientId} AND "voidedAt" IS NULL AND flags @> '["SCRATCH_PRIZE"]'::jsonb
          AND narration LIKE 'SCRATCH %' AND split_part(narration, ' ', 2) = ANY(${part}::text[])`;
      if (live.length) {
        throw new ScratchPartProblemError(
          `194R could not be recorded: Off-portal payments already has a live row for ${live.map((l) => l.card).slice(0, 10).join(', ')} — void it there first. Nothing in this part was applied.`,
          live.map((l) => ({ cardNumber: l.card, reason: '194R: Off-portal payments already has a live row for this card — void it there first.' })),
        );
      }
    }

    const totalPaise = paid.reduce((s, p) => s + p.amountPaise, 0n);
    let upload: { id: string; recordedCount: number; totalPaise: bigint };
    if (ctx.offPortalUploadId) {
      // A later part (or a re-upload) of the SAME result file: append to its register upload (register lock held).
      const prev = await tx.offPortalPaymentUpload.findFirst({
        where: { id: ctx.offPortalUploadId, clientId, fileSha256: ctx.file.fileSha256 },
        select: { id: true, recordedCount: true, totalPaise: true, acknowledged: true, rowsInFile: true },
      });
      if (!prev) throw new ConflictException('194R could not be recorded: this file’s Off-portal payments upload was not found — nothing in this part was applied.');
      const ack = (prev.acknowledged && typeof prev.acknowledged === 'object' && !Array.isArray(prev.acknowledged) ? prev.acknowledged : {}) as Record<string, unknown>;
      const recordedCount = prev.recordedCount + paid.length;
      const sum = prev.totalPaise + totalPaise;
      await tx.offPortalPaymentUpload.update({
        where: { id: prev.id },
        data: {
          recordedCount,
          skippedCount: 0, // see the create below: FAILED/RETURNED/refused rows are not register errors
          totalPaise: sum,
          acknowledged: {
            ...ack,
            SCRATCH_PRIZE: Number(ack.SCRATCH_PRIZE ?? 0) + paid.length,
            TDS_METHOD_PENDING: Number(ack.TDS_METHOD_PENDING ?? 0) + paid.length,
          } as Prisma.InputJsonValue,
        },
      });
      upload = { id: prev.id, recordedCount, totalPaise: sum };
    } else {
      const created = await tx.offPortalPaymentUpload.create({
        data: {
          clientId,
          fileName: scratchUploadFileName(ctx.campaign.code, ctx.file.fileName),
          fileKey: ctx.file.fileKey,
          fileSha256: ctx.file.fileSha256,
          rowsInFile: ctx.file.rowsInFile,
          recordedCount: paid.length,
          // The register shows skippedCount as "Not recorded (errors)". A bank-result file's FAILED / RETURNED /
          // refused rows are not register errors (they are reported on the scratch result page + Downloads report),
          // so a scratch upload never has register errors. (E2E 2026-12-03: a FAILED row showed as "errors 1".)
          skippedCount: 0,
          totalPaise,
          acknowledged: { SCRATCH_PRIZE: paid.length, TDS_METHOD_PENDING: paid.length },
          uploadedById: actorUserId,
        },
        select: { id: true },
      });
      upload = { id: created.id, recordedCount: paid.length, totalPaise };
    }

    const rowIdByCard = new Map<string, string>();
    for (const part of chunks(paid, 500)) {
      const data = part.map((p) => {
        const c = cards.get(p.cardId)!;
        const r = res.byCard.get(p.cardId)!;
        return {
          clientId,
          uploadId: upload.id,
          rowNumber: p.rowNumber,
          outletCode: r.outletCode,
          outletCodeKey: c.outletCodeKey,
          outletName: c.outletName ?? c.outletCode,
          onPortalAtUpload: r.onPortal,
          phone: c.outletMobile || null,
          filePan: null,
          portalPan: r.portalPan,
          panNumber: r.panNumber,
          bankAccountNumber: null,
          ifsc: null,
          upiId: p.upi,
          amountPaise: p.amountPaise,
          paymentDate: istDayStartInstant(p.paidDay),
          utr: p.utr,
          payoutStream: 'INCENTIVE' as const,
          paymentMode: 'CASH' as const,
          period: p.paidDay.slice(0, 7),
          narration: scratchNarration({ cardNumber: p.cardNumber, ref: p.ref, exportCode: p.exportCode, utr: p.utr }),
          tdsSection: 'SEC_194R' as const,
          tdsMethodology: null,
          flags: [...SCRATCH_ROW_FLAGS, ...r.flags],
          supersedesOffPlatformEntryId: null,
          createdById: actorUserId,
        };
      });
      const created = await tx.offPortalPayment.createManyAndReturn({ data, select: { id: true, narration: true } });
      const byNarration = new Map(created.map((x) => [x.narration, x.id]));
      for (const [i, p] of part.entries()) {
        const id = byNarration.get(data[i].narration);
        if (!id) {
          throw new ScratchPartProblemError('194R could not be recorded (register row not created) — nothing in this part was applied. Please try again.', [
            { cardNumber: p.cardNumber, reason: '194R: the register row was not created — upload the same file again.' },
          ]);
        }
        rowIdByCard.set(p.cardId, id);
      }
    }

    // Off-portal payees — only outlets NOT on the portal; an existing payee is never overwritten (§6A.3).
    const payees = new Map<string, { outletCode: string; name: string; phone: string | null; upiId: string }>();
    for (const p of paid) {
      const c = cards.get(p.cardId)!;
      if (res.byCard.get(p.cardId)!.onPortal) continue;
      payees.set(c.outletCodeKey, { outletCode: c.outletCode, name: c.outletName ?? c.outletCode, phone: c.outletMobile || null, upiId: p.upi });
    }
    for (const part of chunks([...payees.entries()], 500)) {
      await tx.offPortalPayee.createMany({
        data: part.map(([key, v]) => ({ clientId, outletCodeKey: key, createdById: actorUserId, ...v })),
        skipDuplicates: true,
      });
    }

    const now = new Date();
    for (const part of chunks(paid)) {
      const ids = part.map((p) => p.cardId);
      const pids = part.map((p) => rowIdByCard.get(p.cardId)!);
      const done = await tx.$queryRaw<{ id: string }[]>`
        UPDATE scratch_cards AS c SET "offPortalPaymentId" = v.pid, "tdsRecordedAt" = ${now}, "updatedAt" = ${now}
        FROM unnest(${ids}::text[], ${pids}::text[]) AS v(id, pid)
        WHERE c.id = v.id AND c."clientId" = ${clientId} AND c."payoutStatus" = 'PAID' AND c."offPortalPaymentId" IS NULL
        RETURNING c.id`;
      if (done.length !== part.length) {
        const ok = new Set(done.map((x) => x.id));
        const missed = part.filter((p) => !ok.has(p.cardId));
        throw new ScratchPartProblemError(
          `194R could not be recorded: ${missed.length} card(s) changed while the file was applied — nothing in this part was applied. Preview the file again.`,
          missed.map((p) => ({ cardNumber: p.cardNumber, reason: '194R: the card changed while the file was applied — preview the file again.' })),
        );
      }
      await tx.scratchTdsEvent.createMany({
        data: part.map((p) => ({
          clientId,
          cardId: p.cardId,
          kind: 'RECORDED' as const,
          offPortalPaymentId: rowIdByCard.get(p.cardId)!,
          importId: ctx.importId,
          actorUserId,
          note: `Recorded in Off-portal payments (194R, TDS method not yet recorded) — ${p.exportCode}, UTR ${p.utr}${p.correctionReason ? ` — correction FAILED → PAID: ${p.correctionReason}` : ''}`.slice(0, 1000),
        })),
      });
    }
    await tx.auditLog.create({
      data: {
        action: 'IMPORT',
        entityType: 'OFF_PORTAL_PAYMENT_UPLOAD',
        entityId: upload.id,
        actorId: actorUserId,
        newValues: {
          clientId,
          recorded: paid.length,
          totalPaise: totalPaise.toString(),
          uploadRecordedCount: upload.recordedCount,
          uploadTotalPaise: upload.totalPaise.toString(),
          appended: !!ctx.offPortalUploadId,
          fileSha256: ctx.file.fileSha256,
          acknowledged: { SCRATCH_PRIZE: paid.length, TDS_METHOD_PENDING: paid.length },
        },
        metadata: {
          action: 'scratch_194r_record',
          campaignId: ctx.campaign.id,
          scratchImportId: ctx.importId,
          part: ctx.part,
          tdsMethodology: null,
        } as Prisma.InputJsonValue,
      },
    });
    return { offPortalUploadId: upload.id, recorded: { cards: paid.length, paise: totalPaise }, notes: [] };
  }

  // ── PAID → FAILED (bank return) → void ──────────────────────────────────────────────────────────────────────────

  async onBankReturn(ctx: ScratchPayoutHookContext, returned: ScratchReturnedCard[]): Promise<ScratchReturnHookResult> {
    if (!returned.length) return { voided: 0, noRow: 0, notes: [] };
    const { tx, clientId, actorUserId } = ctx;
    const withRow = returned.filter((r) => r.offPortalPaymentId);
    const noRow = returned.length - withRow.length;
    const notes: string[] = [];
    let voided = 0;
    if (withRow.length) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${registerLockKey(clientId)}))`;
      const regRows: Array<{ id: string; tdsSection: string; paymentDate: Date; period: string; panNumber: string | null }> = [];
      for (const part of chunks(withRow.map((r) => r.offPortalPaymentId!))) {
        regRows.push(
          ...(await tx.offPortalPayment.findMany({
            where: { clientId, id: { in: part }, voidedAt: null },
            select: { id: true, tdsSection: true, paymentDate: true, period: true, panNumber: true },
          })),
        );
      }
      const prefetchedDeductions = await prefetchVoidTdsDeductions(tx, clientId, regRows);
      const now = new Date();
      const m8: Array<{ card: ScratchReturnedCard; a: { voidedAt: string; voidedById: string | null; voidReason: string | null } }> = [];
      for (const card of withRow) {
        const pid = card.offPortalPaymentId!;
        const r = await voidOffPortalPaymentTx(
          tx,
          { clientId, id: pid, actorId: actorUserId, reason: `Scratch bank return: ${card.cardNumber} · ${card.reason}`.slice(0, 500) },
          { alreadyVoidedOk: true, prefetchedDeductions },
        );
        const voidedAt = r.voided ? new Date(r.voidedAt) : new Date(r.alreadyVoided.voidedAt);
        if (r.voided) voided++;
        else m8.push({ card, a: r.alreadyVoided });
        const n = await tx.scratchCard.updateMany({
          where: { id: card.cardId, clientId, offPortalPaymentId: pid },
          data: { offPortalPaymentId: null, tdsVoidedAt: voidedAt, updatedAt: now },
        });
        if (n.count !== 1) {
          throw new ScratchPartProblemError(`194R void failed: card ${card.cardNumber} changed while the file was applied — nothing in this part was applied. Preview the file again.`, [
            { cardNumber: card.cardNumber, reason: '194R void: the card changed while the file was applied — preview the file again.' },
          ]);
        }
        await tx.scratchTdsEvent.create({
          data: {
            clientId,
            cardId: card.cardId,
            kind: r.voided ? 'VOIDED' : 'ALREADY_VOIDED',
            offPortalPaymentId: pid,
            importId: ctx.importId,
            actorUserId,
            note: r.voided
              ? `Voided in Off-portal payments — bank return: ${card.reason}`
              : `Already voided in the register on ${r.alreadyVoided.voidedAt} (${r.alreadyVoided.voidReason ?? 'no reason'}) — nothing more to void`,
          },
        });
        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'ScratchCard',
            entityId: card.cardId,
            actorId: actorUserId,
            oldValues: { offPortalPaymentId: pid },
            newValues: { offPortalPaymentId: null, tdsVoidedAt: voidedAt.toISOString(), tds: r.voided ? 'VOIDED' : 'ALREADY_VOIDED' },
            metadata: { clientId, campaignId: ctx.campaign.id, importId: ctx.importId, source: 'scratch-194r-void', cardNumber: card.cardNumber } as Prisma.InputJsonValue,
          },
        });
      }
      if (m8.length) {
        const names = await nameOf(tx, clientId, m8.map((x) => x.a.voidedById));
        notes.push(
          ...listM8(
            m8.map((x) =>
              alreadyVoidedText(x.card.cardNumber, { voidedAt: x.a.voidedAt, by: x.a.voidedById ? (names.get(x.a.voidedById) ?? 'Unknown person') : 'Unknown person', reason: x.a.voidReason }),
            ),
          ),
        );
      }
    }
    return { voided, noRow, notes };
  }

  async afterCommit(clientId: string): Promise<void> {
    invalidateOffPortalPresence(clientId);
  }

  // ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

  private async cards(db: Tx, clientId: string, ids: string[]): Promise<Map<string, CardRow>> {
    const out = new Map<string, CardRow>();
    for (const part of chunks([...new Set(ids)])) {
      const rows = await db.scratchCard.findMany({
        where: { clientId, id: { in: part } },
        select: {
          id: true,
          cardNumber: true,
          payoutStatus: true,
          offPortalPaymentId: true,
          redemption: { select: { outletMobile: true, outlet: { select: { id: true, outletCode: true, outletCodeKey: true, name: true, tdsSameAsOutletId: true } } } },
        },
      });
      // Gifsy "same shop as X" (owner 2026-12-08): a no-ID outlet's prizes are recorded under outlet X's ID.
      const sameAsIds = [...new Set(rows.map((r) => (r.redemption && !r.redemption.outlet.outletCode ? r.redemption.outlet.tdsSameAsOutletId : null)).filter((x): x is string => !!x))];
      const sameAs = new Map(
        (sameAsIds.length ? await db.scratchOutlet.findMany({ where: { clientId, id: { in: sameAsIds } }, select: { id: true, outletCode: true, outletCodeKey: true } }) : [])
          .filter((x) => !!x.outletCode)
          .map((x) => [x.id, x]),
      );
      for (const r of rows) {
        if (!r.redemption) continue;
        // A rep-added outlet with no ID yet: recorded under its internal reference NOID-<id> ("record now, carry over",
        // owner 2026-12-08) — re-keyed to the real ID when head office assigns it (scratch-tds-carry-over.ts).
        const o = r.redemption.outlet;
        const same = !o.outletCode && o.tdsSameAsOutletId ? sameAs.get(o.tdsSameAsOutletId) : undefined;
        const ref = o.outletCode ? { code: o.outletCode, key: o.outletCodeKey } : same ? { code: same.outletCode, key: same.outletCodeKey } : noIdTdsRef(o.id);
        out.set(r.id, {
          id: r.id,
          cardNumber: r.cardNumber,
          payoutStatus: r.payoutStatus,
          offPortalPaymentId: r.offPortalPaymentId,
          outletCode: ref.code,
          outletCodeKey: ref.key,
          outletName: r.redemption.outlet.name,
          outletMobile: r.redemption.outletMobile,
        });
      }
    }
    return out;
  }

  private async resolve(
    db: Tx,
    clientId: string,
    cards: CardRow[],
  ): Promise<{ byCard: Map<string, ScratchPayeeResolution>; ambiguous: string[]; ambiguousCards: Map<string, string> }> {
    const matches = await resolvePortalOutlets(db, clientId, [...new Set(cards.map((c) => c.outletCodeKey))]);
    const byCard = new Map<string, ScratchPayeeResolution>();
    const ambiguous = new Set<string>();
    /** card id → the ambiguous-outlet reason (Q6: the error report names each card). */
    const ambiguousCards = new Map<string, string>();
    for (const c of cards) {
      const r = resolveScratchPayee(c.outletCode, matches.get(c.outletCodeKey) ?? []);
      if ('ambiguous' in r) {
        ambiguous.add(r.ambiguous);
        ambiguousCards.set(c.id, r.ambiguous);
      } else byCard.set(c.id, r);
    }
    return { byCard, ambiguous: [...ambiguous], ambiguousCards };
  }
}
