/**
 * Add-outlets logic for visibility campaigns (Lane B, Phase 2) — PURE: parse the "Outlet code" upload, classify each
 * requested outlet into the contract's preview statuses, build the filter `where`, and build the refused-rows workbook.
 * The service loads the data (outlets, memberships) and calls `classifyOutletRows` both at PREVIEW and again at CONFIRM
 * (under the campaign advisory lock), so the rules can never differ between what was shown and what is written.
 */
import * as XLSX from 'xlsx';
import type { Prisma } from '@prisma/client';
import { buildXlsx } from '../../common/xlsx';
import { readSpinSheet } from '../../spin/list/spin-xlsx';
import {
  visibilityNotApplicable,
  visibilityOutOfScopeReason,
  visibilityUniverseBase,
  withVisibilityProgramWhere,
  withoutCampaignScope,
  type VisibilityProgramScopeLike,
} from '../visibility-scope.helper';
import {
  CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE,
  OUTLET_PREVIEW_ADDABLE,
  OUTLET_PREVIEW_STATUSES,
  OUTLET_PREVIEW_STATUS_LABEL,
  campaignClashMessage,
  monthRangesOverlap,
  shiftCampaignMonth,
  type CampaignClash,
  type OutletFilterPreviewRequest,
  type OutletPreviewRow,
  type OutletPreviewStatus,
} from './campaigns.contract';
import {
  CAMPAIGN_DUPLICATE_IN_FILE_MESSAGE,
  CAMPAIGN_UNKNOWN_CODE_MESSAGE,
  CAMPAIGN_UPLOAD_EMPTY_MESSAGE,
  CAMPAIGN_UPLOAD_ROW_NO_CODE_MESSAGE,
  CAMPAIGN_UPLOAD_UNREADABLE_MESSAGE,
  campaignAlreadyInMessage,
  campaignReAddAfterGapMessage,
} from './campaign-messages';

/** Most outlet rows one upload / filter preview may carry. */
export const CAMPAIGN_OUTLETS_MAX_ROWS = 10_000;
/** A preview can be confirmed for this long. */
export const CAMPAIGN_PREVIEW_TTL_MS = 2 * 60 * 60 * 1000;

export interface RequestedOutletRow {
  rowNumber: number | null;
  outletCode: string;
}

/** Upper-case, trimmed match key for an outlet code (matching ignores case). */
export const codeKey = (code: string): string => code.trim().toUpperCase();

// ── Upload parsing ────────────────────────────────────────────────────────────

const normHeader = (v: unknown): string => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function cellText(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.v === undefined || cell.v === null) return '';
  // The formatted text keeps a code like 00123 (a number cell would lose the zeros); fall back to the raw value.
  const s = typeof cell.w === 'string' && cell.w !== '' ? cell.w : String(cell.v);
  return s.trim();
}

/** Parse the upload: single column "Outlet code" (any position, header row = first non-blank row). */
export function parseOutletCodeUpload(buf: Buffer): { rows: RequestedOutletRow[] } | { error: string } {
  let read: ReturnType<typeof readSpinSheet>;
  try {
    read = readSpinSheet(buf, CAMPAIGN_OUTLETS_MAX_ROWS);
  } catch {
    return { error: CAMPAIGN_UPLOAD_UNREADABLE_MESSAGE };
  }
  if ('fault' in read) return { error: read.fault };
  const { sheet, range, isBlank } = read;
  if (!sheet) return { error: CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE };
  let headerRow = -1;
  for (let r = range.s.r; r <= range.e.r; r++) {
    if (!isBlank(r)) {
      headerRow = r;
      break;
    }
  }
  if (headerRow < 0) return { error: CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE };
  let codeCol = -1;
  for (let c = range.s.c; c <= range.e.c; c++) {
    const v = (sheet[XLSX.utils.encode_cell({ r: headerRow, c })] as XLSX.CellObject | undefined)?.v;
    if (normHeader(v) === 'outlet code') {
      codeCol = c;
      break;
    }
  }
  if (codeCol < 0) return { error: CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE };
  const rows: RequestedOutletRow[] = [];
  for (let r = headerRow + 1; r <= range.e.r; r++) {
    if (isBlank(r)) continue;
    const code = cellText(sheet[XLSX.utils.encode_cell({ r, c: codeCol })] as XLSX.CellObject | undefined);
    rows.push({ rowNumber: r + 1, outletCode: code });
  }
  if (rows.length === 0 || rows.every((x) => x.outletCode === '')) return { error: CAMPAIGN_UPLOAD_EMPTY_MESSAGE };
  if (rows.length > CAMPAIGN_OUTLETS_MAX_ROWS) {
    return { error: `The file has more than ${CAMPAIGN_OUTLETS_MAX_ROWS} outlet rows. Split it into smaller files.` };
  }
  return { rows };
}

// ── Filter → Prisma where ─────────────────────────────────────────────────────

const clean = (xs: string[] | undefined): string[] =>
  [...new Set((xs ?? []).map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))];

/**
 * Outlets of the visibility universe (the existing scope helpers, WITHOUT any campaign clause) narrowed by the filter.
 * Each list matches case-insensitively; an empty / absent list does not narrow.
 */
export function campaignFilterWhere(
  clientId: string,
  cfg: VisibilityProgramScopeLike & { outletScope: ReadonlyArray<string> },
  f: OutletFilterPreviewRequest,
): Prisma.OutletWhereInput {
  const ci = (field: 'state' | 'zone' | 'programName' | 'programCategory', vals: string[]): Prisma.OutletWhereInput => ({
    OR: vals.map((v) => ({ [field]: { equals: v, mode: 'insensitive' } }) as Prisma.OutletWhereInput),
  });
  // The universe WITHOUT the campaign clause (we are choosing which outlets join a campaign).
  const scope = withoutCampaignScope(cfg);
  const and: Prisma.OutletWhereInput[] = [withVisibilityProgramWhere(visibilityUniverseBase(clientId, scope.outletScope), scope)];
  const states = clean(f.states);
  const zones = clean(f.zones);
  const types = clean(f.outletTypes);
  const programs = clean(f.programs);
  const subPrograms = clean(f.subPrograms);
  if (states.length) and.push(ci('state', states));
  if (zones.length) and.push(ci('zone', zones));
  if (programs.length) and.push(ci('programName', programs));
  if (subPrograms.length) and.push(ci('programCategory', subPrograms));
  if (types.length) {
    and.push({ outletType: { OR: types.map((t) => ({ code: { equals: t, mode: 'insensitive' as const } })) } });
  }
  return { AND: and };
}

// ── Classification ────────────────────────────────────────────────────────────

/** The outlet fields classification reads. */
export const CLASSIFY_OUTLET_SELECT = {
  id: true,
  outletCode: true,
  name: true,
  state: true,
  zone: true,
  deletedAt: true,
  deactivatedAt: true,
  isActive: true,
  kycIntent: true,
  programName: true,
  programCategory: true,
  outletType: { select: { code: true } },
} as const;

export interface ClassifyOutlet {
  id: string;
  outletCode: string;
  name: string | null;
  state: string | null;
  zone: string | null;
  deletedAt: Date | null;
  deactivatedAt: Date | null;
  isActive: boolean;
  kycIntent: string | null;
  programName: string | null;
  programCategory: string | null;
  outletType: { code: string } | null;
}

/** An active (removedAt null) membership of THIS campaign. */
export interface OwnMembership {
  id: string;
  fromMonth: string;
  toMonth: string;
}

/** An active membership of ANOTHER non-archived campaign of the tenant. */
export interface OtherMembership {
  outletId: string;
  campaignId: string;
  campaignName: string;
  fromMonth: string;
  toMonth: string;
}

/** What the confirm writes for an addable row. */
export type AddAction = { kind: 'CREATE' } | { kind: 'EXTEND'; membershipId: string };

export interface ClassifiedRow extends OutletPreviewRow {
  action: AddAction | null;
}

export interface ClassifyInput {
  requested: RequestedOutletRow[];
  /** Tenant outlets by codeKey (a live outlet preferred over a removed one with the same code). */
  outletsByCode: Map<string, ClassifyOutlet>;
  cfg: VisibilityProgramScopeLike & { outletScope: ReadonlyArray<string> };
  /** Membership months the add would write. */
  fromMonth: string;
  toMonth: string;
  ownByOutlet: Map<string, OwnMembership>;
  othersByOutlet: Map<string, OtherMembership[]>;
}

/** Plain reason an outlet's TYPE / PROGRAMME keeps it out of visibility (the existing helper's words). */
function notApplicableReason(o: ClassifyOutlet, cfg: ClassifyInput['cfg']): string {
  return (
    visibilityOutOfScopeReason({ ...o, deletedAt: null, deactivatedAt: null, kycIntent: null, isActive: true }, cfg) ??
    'This outlet is not part of the visibility programme.'
  );
}

export function classifyOutletRows(rawInput: ClassifyInput): ClassifiedRow[] {
  // Membership is what we are deciding — the scope rules apply WITHOUT the campaign clause.
  const input: ClassifyInput = { ...rawInput, cfg: withoutCampaignScope(rawInput.cfg) };
  const seen = new Set<string>();
  const out: ClassifiedRow[] = [];
  for (const req of input.requested) {
    const code = (req.outletCode ?? '').trim();
    const base = { rowNumber: req.rowNumber, outletCode: code, outletId: null, outletName: null, state: null, zone: null, clash: null };
    const row = (status: OutletPreviewStatus, message: string | null, extra: Partial<ClassifiedRow> = {}): ClassifiedRow => ({
      ...base,
      status,
      statusLabel: OUTLET_PREVIEW_STATUS_LABEL[status],
      message,
      action: null,
      ...extra,
    });
    if (!code) {
      out.push(row('UNKNOWN_CODE', CAMPAIGN_UPLOAD_ROW_NO_CODE_MESSAGE));
      continue;
    }
    const key = codeKey(code);
    if (seen.has(key)) {
      out.push(row('DUPLICATE_IN_FILE', CAMPAIGN_DUPLICATE_IN_FILE_MESSAGE));
      continue;
    }
    seen.add(key);
    const o = input.outletsByCode.get(key);
    if (!o) {
      out.push(row('UNKNOWN_CODE', CAMPAIGN_UNKNOWN_CODE_MESSAGE));
      continue;
    }
    const who = { outletId: o.id, outletCode: o.outletCode, outletName: o.name, state: o.state, zone: o.zone };
    // Can never be captured as it stands → refused (removed / deactivated / not interested / wrong type or programme).
    if (o.deletedAt || o.deactivatedAt || o.kycIntent === 'NOT_INTERESTED') {
      out.push(row('NOT_APPLICABLE', visibilityOutOfScopeReason(o, input.cfg), who));
      continue;
    }
    if (visibilityNotApplicable(o, input.cfg)) {
      out.push(row('NOT_APPLICABLE', notApplicableReason(o, input.cfg), who));
      continue;
    }
    // Already in THIS campaign.
    let action: AddAction = { kind: 'CREATE' };
    const own = input.ownByOutlet.get(o.id);
    if (own) {
      if (own.toMonth >= input.toMonth) {
        out.push(row('ALREADY_IN', campaignAlreadyInMessage(own.fromMonth, own.toMonth), who));
        continue;
      }
      // A membership that was ended early (it had captures): ending this month or last month → put back = extend the
      // same row to the end (no gap). A gap cannot be represented by one active row → refused, said plainly.
      if (own.toMonth >= shiftCampaignMonth(input.fromMonth, -1)) {
        action = { kind: 'EXTEND', membershipId: own.id };
      } else {
        out.push(row('ALREADY_IN', campaignReAddAfterGapMessage(own.fromMonth, own.toMonth), who));
        continue;
      }
    }
    // Overlap with another live (non-archived) campaign.
    const other = (input.othersByOutlet.get(o.id) ?? []).find((m) =>
      monthRangesOverlap(m.fromMonth, m.toMonth, input.fromMonth, input.toMonth),
    );
    if (other) {
      const clash: CampaignClash = {
        outletId: o.id,
        outletCode: o.outletCode,
        outletName: o.name,
        otherCampaignId: other.campaignId,
        otherCampaignName: other.campaignName,
        otherFromMonth: other.fromMonth,
        otherToMonth: other.toMonth,
        fromMonth: input.fromMonth,
        toMonth: input.toMonth,
      };
      out.push(row('CLASH', campaignClashMessage(clash), { ...who, clash }));
      continue;
    }
    // KYC pending / parked: added, with the warning shown.
    if (!o.isActive || o.kycIntent === 'PARKED') {
      out.push(row('NOT_CAPTURABLE_WARN', visibilityOutOfScopeReason(o, input.cfg), { ...who, action }));
      continue;
    }
    out.push(row('WILL_ADD', null, { ...who, action }));
  }
  return out;
}

export function countStatuses(rows: Array<Pick<OutletPreviewRow, 'status'>>): Record<OutletPreviewStatus, number> {
  const counts = Object.fromEntries(OUTLET_PREVIEW_STATUSES.map((s) => [s, 0])) as Record<OutletPreviewStatus, number>;
  for (const r of rows) counts[r.status] += 1;
  return counts;
}

export const isAddable = (r: Pick<OutletPreviewRow, 'status'>): boolean => OUTLET_PREVIEW_ADDABLE.has(r.status);

/** The row as stored / returned (the internal `action` is dropped). */
export function publicRow(r: ClassifiedRow): OutletPreviewRow {
  const { action: _action, ...rest } = r;
  return rest;
}

// ── Refused rows workbook ─────────────────────────────────────────────────────

export const REFUSED_SHEET_NAME = 'Refused outlets';

export function refusedRowsXlsx(rows: OutletPreviewRow[]): Buffer {
  return buildXlsx([
    {
      name: REFUSED_SHEET_NAME,
      rows: rows.map((r) => ({
        'Row in file': r.rowNumber ?? '',
        'Outlet code': r.outletCode,
        'Outlet name': r.outletName ?? '',
        State: r.state ?? '',
        Zone: r.zone ?? '',
        Status: r.statusLabel,
        Reason: r.message ?? '',
      })),
    },
  ]);
}
