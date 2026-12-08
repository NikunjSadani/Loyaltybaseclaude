/**
 * Bulk allocation from the pool — BACKGROUND run (owner 2026-12-08). Shared by the bulk-allocation service (confirm /
 * progress) and the export kind `scratch-bulk-allocation` (the Downloads worker run), kept in its own file so the kind
 * and the service never import each other at load time. Same pattern as scratch-payout-apply.contract.ts.
 */
import { BadRequestException } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

export const SCRATCH_BULK_ALLOCATION_KIND = 'scratch-bulk-allocation';
/** Marker on the run's IMPORT audit row (= the run TICKET + its live progress). */
export const BULK_RUN_MARK = 'scratch-bulk-allocation';
/** A confirmed run must START within this long; a run that started may resume (worker reclaim) within this long of its start. */
export const BULK_RUN_WINDOW_MINUTES = 60;

export type BulkRunState = 'QUEUED' | 'RUNNING' | 'DONE' | 'STOPPED' | 'NOT_STARTED';

/**
 * Params stored on the ExportRequest. Only the confirm endpoint writes them; `ticketId` must name the confirm's run
 * audit row for THIS user + tenant + campaign + preview (checked + bound by the run). `campaignCode` / `fileName` are
 * DISPLAY only (Downloads label) — never trusted for any decision.
 */
export interface ScratchBulkAllocationParams {
  campaignId: string;
  previewId: string;
  ticketId: string;
  fileSha256: string;
  campaignCode: string;
  fileName: string;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
export const BULK_NOT_FROM_PAGE_MESSAGE =
  'A bulk allocation file can only be applied from the Allocate page of the campaign (download the template, preview, then confirm).';
export const BULK_ROLE_MESSAGE = 'Only head office (client admin) or Gifsy working in this brand can allocate cards from the pool with Excel.';

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');

/** Pool operators only: CLIENT_ADMIN, or a GIFSY_ADMIN assumed into the brand. */
export function isBulkOperator(user: JwtPayload | null | undefined): boolean {
  if (!user?.clientId) return false;
  return user.role === 'CLIENT_ADMIN' || (user.role === 'GIFSY_ADMIN' && user.assumed === true);
}

/** Pure shape check (the ticket itself is checked against the database by the run). */
export function parseBulkAllocationParams(raw: unknown, user: JwtPayload): ScratchBulkAllocationParams {
  if (!isBulkOperator(user)) throw new BadRequestException(BULK_ROLE_MESSAGE);
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const id = (k: string) => (typeof o[k] === 'string' && ID_RE.test(o[k] as string) ? (o[k] as string) : null);
  const campaignId = id('campaignId');
  const previewId = id('previewId');
  const ticketId = id('ticketId');
  const fileSha256 = typeof o.fileSha256 === 'string' && SHA_RE.test(o.fileSha256) ? o.fileSha256 : null;
  if (!campaignId || !previewId || !ticketId || !fileSha256) throw new BadRequestException(BULK_NOT_FROM_PAGE_MESSAGE);
  return { campaignId, previewId, ticketId, fileSha256, campaignCode: text(o.campaignCode, 40), fileName: text(o.fileName, 200) };
}
