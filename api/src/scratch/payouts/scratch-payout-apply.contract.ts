/**
 * Scratch payout result — BACKGROUND apply (owner 2026-12-03; SCRATCH-CARD-MODULE-DESIGN.md §5.2a "As built"). Shared by
 * the payouts service (confirm / progress) and the export kind `scratch-payout-apply` (the Downloads worker run), kept
 * in its own file so the kind and the service never import each other at load time.
 */
import { BadRequestException } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

export const SCRATCH_PAYOUT_APPLY_KIND = 'scratch-payout-apply';

/** A confirm's apply ticket is good for this long before its run starts (a run that already started may be retried). */
export const PAYOUT_APPLY_TICKET_MINUTES = 60;

/** The per-confirm IMPORT audit row (= the apply TICKET + its live progress) carries this marker in `metadata`. */
export const PAYOUT_APPLY_TICKET_MARK = 'scratch-payout-apply';

export type PayoutApplyState = 'QUEUED' | 'RUNNING' | 'DONE' | 'STOPPED' | 'NOT_STARTED';

/**
 * Params stored on the ExportRequest. Only the confirm endpoint writes them; `ticketId` must name the confirm's IMPORT
 * audit row for THIS user + campaign + file (checked + bound single-use by the run). `campaignCode` / `fileName` are
 * DISPLAY only (Downloads label) — never trusted for any decision.
 */
export interface ScratchPayoutApplyParams {
  campaignId: string;
  importId: string;
  fileSha256: string;
  ticketId: string;
  campaignCode: string;
  fileName: string;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
export const PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE =
  'A payment result file can only be applied from the Payments page of the campaign (upload, preview, then Apply).';

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');

/** Pure shape check (the ticket itself is checked against the database by the run). */
export function parsePayoutApplyParams(raw: unknown, user: JwtPayload): ScratchPayoutApplyParams {
  if (!user || user.role !== 'GIFSY_ADMIN' || user.assumed !== true || !user.clientId) {
    throw new BadRequestException('Only a Gifsy admin working in this brand can apply a payment result file.');
  }
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const id = (k: string) => (typeof o[k] === 'string' && ID_RE.test(o[k] as string) ? (o[k] as string) : null);
  const campaignId = id('campaignId');
  const importId = id('importId');
  const ticketId = id('ticketId');
  const fileSha256 = typeof o.fileSha256 === 'string' && SHA_RE.test(o.fileSha256) ? o.fileSha256 : null;
  if (!campaignId || !importId || !ticketId || !fileSha256) throw new BadRequestException(PAYOUT_APPLY_NOT_FROM_PAGE_MESSAGE);
  return { campaignId, importId, fileSha256, ticketId, campaignCode: text(o.campaignCode, 40), fileName: text(o.fileName, 200) };
}
