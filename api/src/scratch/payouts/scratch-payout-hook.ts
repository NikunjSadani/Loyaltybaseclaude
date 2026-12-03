/**
 * Hook points for B5b (the scratch 194R recorder — SCRATCH-CARD-MODULE-DESIGN.md §6A). TENANT-SCOPED.
 *
 * B2 calls these from the payout-import CONFIRM, INSIDE each PART's transaction (owner 2026-12-02: a result file is
 * applied in parts of ≤ 500 cards, each its own transaction; §6A.5 #4 holds per part: card status, register rows,
 * ScratchTdsEvent and AuditLog of that part commit or roll back together). A hook that throws rolls back ITS PART only
 * — that part is reported loudly as not applied; parts already applied stay applied.
 *
 *  - onPaid        — every card the part moved to PAID (EXPORTED → PAID, or the FAILED → PAID correction) (B5b: write
 *                    the OffPortalPayment rows, §6A.2–6A.5). ONE register upload per result FILE: the first part with
 *                    paid cards creates it (`ctx.offPortalUploadId` null) and returns its id; B2 stores it on
 *                    ScratchPayoutImport.offPortalUploadId in the same part transaction and passes it to every later
 *                    part (and to a later re-upload of the same file), which appends its rows to it.
 *  - onBankReturn  — every card the import moved PAID → FAILED (bank return, reason given) (B5b: void via
 *                    voidOffPortalPaymentTx; M8 already-voided = done, never blocks — §6A.6).
 *  - previewNotes  — plain-words lines for the import PREVIEW ("194R: N prizes … will be recorded …", §6A.6 Loudness).
 *  - afterCommit   — after the import committed (B5b: invalidateOffPortalPresence(clientId), §6A.3).
 *
 * B5b binds the real recorder (`../tds/off-portal-recorder.service.ts`). {@link NoopScratchPayoutHook} stays for tests:
 * nothing is recorded in the register, and the preview says so loudly (owner rule: no silent pass-through).
 */
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

export interface ScratchPayoutHookContext {
  tx: Prisma.TransactionClient;
  clientId: string;
  campaign: { id: string; code: string };
  importId: string;
  file: { fileName: string; fileKey: string | null; fileSha256: string; rowsInFile: number };
  actorUserId: string;
  /** The register upload of this file from an earlier part / upload (append to it), or null (create it). */
  offPortalUploadId: string | null;
  /** Which part of this confirm (1-based). */
  part: { index: number; of: number };
}

export interface ScratchPaidCard {
  cardId: string;
  cardNumber: string;
  redemptionId: string;
  ref: string;
  exportId: string;
  exportCode: string;
  amountPaise: bigint;
  /** The UPI it was paid to (the export membership's snapshot). */
  upi: string;
  utr: string;
  /** IST calendar day 'YYYY-MM-DD' from the file's "Paid on". */
  paidDay: string;
  /** Row number in the import sheet (header = 1). */
  rowNumber: number;
  /** FAILED → PAID correction only: the reason written in the file (kept on the 194R event note). */
  correctionReason?: string | null;
}

export interface ScratchReturnedCard {
  cardId: string;
  cardNumber: string;
  redemptionId: string;
  ref: string;
  exportId: string;
  exportCode: string;
  amountPaise: bigint;
  reason: string;
  rowNumber: number;
  /** The card's live register row before the return (null until B5b records rows). */
  offPortalPaymentId: string | null;
}

export interface ScratchPayoutPreviewInput {
  clientId: string;
  campaign: { id: string; code: string };
  paid: { cardId: string; amountPaise: bigint }[];
  returned: { cardId: string; amountPaise: bigint; offPortalPaymentId: string | null }[];
}

export interface ScratchPaidHookResult {
  offPortalUploadId?: string | null;
  recorded?: { cards: number; paise: bigint };
  notes?: string[];
}

export interface ScratchReturnHookResult {
  voided?: number;
  noRow?: number;
  notes?: string[];
}

/** DI token (abstract class) — B5b rebinds it with `{ provide: ScratchPayoutHook, useClass: <recorder> }`. */
export abstract class ScratchPayoutHook {
  abstract previewNotes(db: Prisma.TransactionClient | unknown, input: ScratchPayoutPreviewInput): Promise<string[]>;
  /**
   * `recorded` = what this part wrote (B2 sums the parts into one result line); `notes` = any OTHER plain-words lines.
   */
  abstract onPaid(ctx: ScratchPayoutHookContext, cards: ScratchPaidCard[]): Promise<ScratchPaidHookResult | void>;
  /** `voided` / `noRow` counts (B2 sums the parts); `notes` = per-card lines (M8 "already voided …"). */
  abstract onBankReturn(ctx: ScratchPayoutHookContext, cards: ScratchReturnedCard[]): Promise<ScratchReturnHookResult | void>;
  abstract afterCommit(clientId: string): Promise<void>;
}

/** One card that stopped an import part, with the exact reason (owner 2026-12-03 — the error report names it). */
export interface ScratchPartProblem {
  cardNumber: string;
  reason: string;
}

/**
 * A refusal that rolls back one import PART and names the card(s) that caused it (structured, so the import result and
 * the "rows not applied" workbook say exactly which row / outlet to fix). Thrown by the 194R recorder and by B2's
 * conditional transitions; any other error fails the part without a named card.
 */
export class ScratchPartProblemError extends HttpException {
  constructor(
    message: string,
    readonly problems: ScratchPartProblem[],
    status: number = HttpStatus.CONFLICT,
  ) {
    super(message, status);
  }
}

export const TDS_NOT_RECORDED_NOTE =
  '194R recording is not switched on yet: paid prizes in this file are NOT written to Off-portal payments (it arrives with the 194R recorder). Record them before filing.';

@Injectable()
export class NoopScratchPayoutHook extends ScratchPayoutHook {
  async previewNotes(_db: unknown, input: ScratchPayoutPreviewInput): Promise<string[]> {
    return input.paid.length || input.returned.length ? [TDS_NOT_RECORDED_NOTE] : [];
  }
  async onPaid(_ctx: ScratchPayoutHookContext, _cards: ScratchPaidCard[]): Promise<ScratchPaidHookResult | void> {
    /* B5b: §6A.2–6A.5 */
  }
  async onBankReturn(_ctx: ScratchPayoutHookContext, _cards: ScratchReturnedCard[]): Promise<ScratchReturnHookResult | void> {
    /* B5b: §6A.6 + M8 */
  }
  async afterCommit(_clientId: string): Promise<void> {
    /* B5b: invalidateOffPortalPresence */
  }
}
