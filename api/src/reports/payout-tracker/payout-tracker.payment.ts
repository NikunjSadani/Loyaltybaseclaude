/**
 * The CLIENT-FORMAT PAYMENT FILE (owner decisions 2026-12-02) — the Compute page's "Download payout report (<client>
 * format)": the payout-tracker workbook for a FINAL month, released once under the engine's strict pay-once rule.
 *
 * prepareTrackerPayment() is shared by the export kind (which builds + releases the file) and the Compute page
 * pre-check (which shows the SAME blockers / notes / reconciliation before anyone clicks):
 *   - refusals (plain, ExportRefusedException so the Downloads page shows them): quarter run, no client format,
 *     every tracker refusal (imported / future month, engine off, first live month unset), month NOT CLOSED (provisional
 *     — regardless of the Sales Import switch);
 *   - BLOCKERS (owner D1): any outlet the tracker would HOLD BACK for a data problem (rule error, award-type mismatch,
 *     unexpected KPI, missing visibility data) or put on the Exceptions sheet (unknown programme). KYC-withheld outlets
 *     are NOT blockers (lost by design);
 *   - the file: generateTrackerPack(input, now, { paymentFile }) — the email's own builder, month-named About wording;
 *   - its identity (audit H2): fileKey = sha256(payoutKey + per-sheet outlet code → Total Payout / Final Points);
 *   - the release preview (paid pairs = engine OK payout rows of outlets ON the retail sheet; withheld = KYC rows);
 *   - reconciliation (UX-M1): preview ₹ → file ₹ with every difference named.
 */
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ExportRefusedException } from '../../exports/export-kinds';
import type { PrismaService } from '../../prisma/prisma.service';
import type { PointsComputeService } from '../../points-engine/points-compute.service';
import type { ComputePreview } from '../../points-engine/points-compute.types';
import { parseQuarter } from '../../points-engine/points-engine.quarter';
import { failStaleBuilds, findConflicts, loadPriorReleases, refusalMessage, runReleaseOf, type RunRelease } from '../../points-engine/points-compute-releases';
import type { TenantSettingsService } from '../../tenant/tenant-settings.service';
import type { Msg91Service } from '../../notifications/msg91.service';
import { allowedRecipientDomains, loadReportRecipients, splitRecipientsByDomain } from '../../common/report-recipients';
import { esc } from '../scheduled/email-html';
import { PayoutTrackerDataService, type TrackerHeldOutlet } from './payout-tracker.data.service';
import { generateTrackerPack, type TrackerPack } from './payout-tracker.generate';
import { payoutReportFormat } from './payout-tracker.compute-switch';
import { noteList, type TrackerInput, type TrackerNote } from './payout-tracker.types';

const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLong = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTH_LONG[m - 1]} ${y}`;
};
const prevMonth = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};
const dayLabel = (d: Date) => {
  const t = new Date(d.getTime() + 330 * 60_000);
  return `${t.getUTCDate()} ${MONTH_SHORT[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
};

/** The client's format name, from its slug ("bajaj" → "Bajaj") — the button label and the file name use the same. */
export function clientFormatName(clientId: string): string {
  return clientId.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim() || 'Client';
}

export const NOT_CLOSED_MESSAGE = (label: string) =>
  `${label} is not closed yet — the payment file is made only from a closed month (close it in Sales Import first). The internal working file is available meanwhile.`;

export interface TrackerBlocker {
  code: string;
  name: string | null;
  programme: string | null;
  reasons: string[];
  /** 'HELD_BACK' = a rule / config / data problem; 'EXCEPTION' = could not be placed on a sheet (unknown programme). */
  kind: 'HELD_BACK' | 'EXCEPTION';
}

export interface TrackerReconciliation {
  /** Σ the engine preview's OK payout rows (₹) — KYC-withheld rows are already OUTSIDE it (they are SKIP). */
  previewPayout: number;
  /** Σ "Total Payout" on the file's retail sheet. */
  filePayout: number;
  /** Not payable for KYC (outside the preview total already; shown for completeness). */
  kycWithheld: { amount: number; outlets: number };
  /** Outlets the preview pays that are not on the file, with why (sums to previewPayout − filePayout − other). */
  notOnFile: Array<{ code: string; amount: number; why: string }>;
  /** Anything left unexplained (should be 0 — per-part amounts are already whole ₹, so no rounding). */
  other: number;
}

export interface TrackerPaymentPrep {
  formatName: string;
  input: TrackerInput;
  monthly: ComputePreview;
  pack: TrackerPack;
  blockers: TrackerBlocker[];
  fileKey: string;
  release: ComputePreview;
  reconciliation: TrackerReconciliation;
  notes: { client: string[]; ops: string[] };
  /** Σ per sheet, recorded on the release. */
  fileTotals: { retailPayout: number; wsPoints: number; retailOutlets: number; wsOutlets: number };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The client-format file's identity: the run key + every outlet's paid figure per sheet (audit H2). */
export function trackerFileKey(payoutKey: string, pack: Pick<TrackerPack, 'rows'>): string {
  const retail = pack.rows.retail.map((r) => `${r.cells['Customer Code'] ?? ''}=${num(r.cells['Total Payout'])}`).sort();
  const ws = pack.rows.ws.map((r) => `${r.cells['CODE'] ?? ''}=${num(r.cells['Final Points'] ?? r.cells['Total Points'])}`).sort();
  return `pt_${createHash('sha256').update(JSON.stringify({ payoutKey, retail, ws })).digest('hex')}`;
}

/**
 * The engine preview restricted to what the client-format file PAYS: OK payout rows only for the outlets on its retail
 * sheet; KYC-withheld payout rows kept (recorded as withheld).
 */
export function trackerReleasePreview(monthly: ComputePreview, retailCodes: string[]): ComputePreview {
  const onFile = new Set(retailCodes.filter(Boolean));
  return { ...monthly, rows: monthly.rows.filter((r) => !(r.awardType === 'PAYOUT' && r.status === 'OK' && !onFile.has(r.outletCode))) };
}

async function rulesInForceText(prisma: Pick<PrismaService, 'pointsRule'>, clientId: string, monthly: ComputePreview, label: string): Promise<string> {
  const used = monthly.ruleVersionsUsed ?? [];
  const head = `Payouts (₹) and points are calculated by Gifsy using the programme rules in force for ${label}`;
  if (used.length === 0) return `${head}.`;
  const rows = (await prisma.pointsRule.findMany({
    where: { clientId, OR: used.map((u) => ({ ruleId: u.ruleId, version: u.version })) },
    select: { ruleId: true, version: true, name: true, effectiveFrom: true, effectiveTo: true },
  })) as Array<{ ruleId: string; version: number; name: string | null; effectiveFrom: Date; effectiveTo?: Date | null }>;
  // A version closed by a later one (2026-12-10 hand-over) shows its whole window, e.g. "(1 Nov 2026 – 30 Nov 2026)".
  const parts = (rows ?? [])
    .sort((a, b) => (a.name ?? a.ruleId).localeCompare(b.name ?? b.ruleId) || a.version - b.version)
    .map(
      (r) =>
        `${(r.name ?? '').trim() || r.ruleId} v${r.version} (${r.effectiveTo ? `${dayLabel(r.effectiveFrom)} – ${dayLabel(r.effectiveTo)}` : `from ${dayLabel(r.effectiveFrom)}`})`,
    );
  return parts.length ? `${head}: ${parts.join('; ')}.` : `${head}.`;
}

/** See the header. Throws ExportRefusedException (plain message) for every refusal. */
export async function prepareTrackerPayment(
  deps: { prisma: PrismaService; compute: PointsComputeService; settings: TenantSettingsService },
  clientId: string,
  period: string,
  now: Date,
): Promise<TrackerPaymentPrep> {
  if (parseQuarter(period)) throw new ExportRefusedException('The client-format payout report is a month report — pick a month.');
  if ((await payoutReportFormat(deps.prisma, clientId, period)) !== 'CLIENT_TRACKER') {
    throw new ExportRefusedException('This client has no payout report format of its own — use the payout report.');
  }
  const data = new PayoutTrackerDataService(deps.prisma, deps.compute, deps.settings);
  let built: Awaited<ReturnType<PayoutTrackerDataService['buildInputWithEngine']>>;
  try {
    built = await data.buildInputWithEngine(clientId, period, now);
  } catch (e) {
    // The tracker's own refusals (imported / future month, engine off, first live month unset) — plain, for the page.
    if (e instanceof BadRequestException) throw new ExportRefusedException(String((e.getResponse() as { message?: unknown })?.message ?? e.message));
    throw e;
  }
  const { input, monthly, heldBack } = built;
  if (input.provisional) throw new ExportRefusedException(NOT_CLOSED_MESSAGE(input.monthLabel));

  const paymentFile = {
    prevMonthLabel: monthLong(prevMonth(period)),
    rulesInForce: await rulesInForceText(deps.prisma, clientId, monthly, input.monthLabel),
  };
  const pack = await generateTrackerPack(input, now, { paymentFile });
  const retailCodes = pack.rows.retail.map((r) => String(r.cells['Customer Code'] ?? ''));
  // An Exceptions-sheet outlet (unknown programme, e.g. Bajaj's SSS_TOT "TOT" outlets that no KPI covers) blocks the
  // payment file ONLY when it could lose money: it has a non-zero engine award (points or ₹) or an engine ERROR row
  // (amount unknown). An outlet the engine pays nothing (every row skipped / no rule / OK 0) loses nothing by not being
  // on a sheet → not a blocker; it is listed in the ops notes instead (never silent). Held-back outlets always block
  // (they are held because of an engine error / mismatch, so their amount is unknown). Owner D1 2026-12-02 / 12-03.
  // A NEGATIVE points award (engine deduction, tenant opt-in 2026-12-21) does NOT block: this file pays ₹ only, points
  // (and their deductions) go through the engine's points path — such an outlet is listed with the non-earners below.
  const atRisk = new Set<string>();
  for (const r of monthly.rows) {
    if (r.status === 'ERROR' || (r.status === 'OK' && (num(r.points) > 0 || num(r.payoutRupees) !== 0))) atRisk.add(r.outletCode);
  }
  // Re-audit #3: an outlet whose only award is a NEGATIVE points deduction is "points deduction only (no ₹)", not
  // "earns nothing" — its deduction (Σ negative OK points rows) is named in its own ops note.
  const deductionPts = new Map<string, number>();
  for (const r of monthly.rows) {
    if (r.status === 'OK' && r.awardType !== 'PAYOUT' && num(r.points) < 0) deductionPts.set(r.outletCode, (deductionPts.get(r.outletCode) ?? 0) + num(r.points));
  }
  const notAtRisk = pack.rows.exceptions.filter((x) => !atRisk.has(x.code));
  const deductionOnlyExceptions = notAtRisk.filter((x) => deductionPts.has(x.code));
  const zeroExceptions = notAtRisk.filter((x) => !deductionPts.has(x.code));
  const blockers: TrackerBlocker[] = [
    ...heldBack.map((h: TrackerHeldOutlet) => ({ code: h.code, name: h.name, programme: h.programme, reasons: h.reasons, kind: 'HELD_BACK' as const })),
    ...pack.rows.exceptions
      .filter((x) => atRisk.has(x.code))
      .map((x) => ({ code: x.code, name: x.name, programme: null, reasons: [x.reason], kind: 'EXCEPTION' as const })),
  ];

  // Reconciliation (UX-M1): preview ₹ (OK payout rows) → file ₹ (retail Total Payout), every difference named.
  const filePayout = pack.rows.retail.reduce((s, r) => s + num(r.cells['Total Payout']), 0);
  const onFile = new Set(retailCodes);
  const heldWhy = new Map(heldBack.map((h) => [h.code, `held back — ${h.reasons.join('; ')}`]));
  const excWhy = new Map(pack.rows.exceptions.map((x) => [x.code, `not placed on a sheet — ${x.reason}`]));
  const inUniverse = new Set(input.outlets.map((o) => o.code));
  const offFile = new Map<string, number>();
  for (const r of monthly.rows) {
    if (r.status !== 'OK' || r.awardType !== 'PAYOUT' || onFile.has(r.outletCode)) continue;
    offFile.set(r.outletCode, (offFile.get(r.outletCode) ?? 0) + num(r.payoutRupees));
  }
  const notOnFile = [...offFile]
    .filter(([, amount]) => amount !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, amount]) => ({
      code,
      amount,
      why: heldWhy.get(code) ?? excWhy.get(code) ?? (inUniverse.has(code) ? 'not a retail (Unnati / SAMT) outlet' : 'no target or sales record for the month (not in the month’s outlet list)'),
    }));
  const kycRows = monthly.rows.filter((r) => r.skipKind === 'KYC_NOT_APPROVED' && r.awardType === 'PAYOUT');
  const previewPayout = num(monthly.totalPayoutRupees);
  const reconciliation: TrackerReconciliation = {
    previewPayout,
    filePayout,
    kycWithheld: { amount: kycRows.reduce((s, r) => s + num(r.withheldAmount), 0), outlets: new Set(kycRows.map((r) => r.outletCode)).size },
    notOnFile,
    other: previewPayout - filePayout - notOnFile.reduce((s, x) => s + x.amount, 0),
  };

  const all = noteList(input.notes);
  return {
    formatName: clientFormatName(clientId),
    input,
    monthly,
    pack,
    blockers,
    fileKey: trackerFileKey(monthly.payoutKey, pack),
    release: trackerReleasePreview(monthly, retailCodes),
    reconciliation,
    notes: {
      client: all.filter((n) => n.audience === 'client').map((n) => n.text),
      ops: [
        ...all.filter((n) => n.audience === 'ops').map((n) => n.text),
        ...(zeroExceptions.length
          ? [
              `${zeroExceptions.length.toLocaleString('en-IN')} outlet(s) on the Exceptions sheet earn nothing this month, so they do not block the payment file: ` +
                `${zeroExceptions.slice(0, 20).map((x) => `${x.code} (${x.reason})`).join(', ')}${zeroExceptions.length > 20 ? ` … (+${zeroExceptions.length - 20} more)` : ''}`,
            ]
          : []),
        ...(deductionOnlyExceptions.length
          ? [
              `${deductionOnlyExceptions.length.toLocaleString('en-IN')} outlet(s) on the Exceptions sheet have a points deduction only (no ₹), so they do not block the payment file — the deduction is not on this file (it goes through the engine's points credit file): ` +
                `${deductionOnlyExceptions
                  .slice(0, 20)
                  .map((x) => `${x.code} (${(deductionPts.get(x.code) ?? 0).toLocaleString('en-IN')} pts; ${x.reason})`)
                  .join(', ')}${deductionOnlyExceptions.length > 20 ? ` … (+${deductionOnlyExceptions.length - 20} more)` : ''}`,
            ]
          : []),
      ],
    },
    fileTotals: {
      retailPayout: filePayout,
      wsPoints: pack.rows.ws.reduce((s, r) => s + num(r.cells['Final Points'] ?? r.cells['Total Points']), 0),
      retailOutlets: pack.rows.retail.length,
      wsOutlets: pack.rows.ws.length,
    },
  };
}

/** The blocker refusal (owner D1) — names every outlet (capped) and why. */
export function blockersMessage(label: string, blockers: TrackerBlocker[]): string {
  const shown = blockers.slice(0, 10).map((b) => `${b.code}${b.programme ? ` (${b.programme})` : ''}: ${b.reasons.join('; ')}`);
  return (
    `The ${label} payment file cannot be made while ${blockers.length.toLocaleString('en-IN')} outlet${blockers.length === 1 ? '' : 's'} ` +
    `${blockers.length === 1 ? 'has' : 'have'} a data problem — fix ${blockers.length === 1 ? 'it' : 'them'} first (a period is paid only once): ` +
    `${shown.join(' · ')}${blockers.length > 10 ? ` · … and ${blockers.length - 10} more` : ''}`
  );
}

/** The pay-once refusal this exact file would get now (null = allowed). */
export async function trackerPayOnceRefusal(
  db: Parameters<typeof loadPriorReleases>[0],
  user: Pick<JwtPayload, 'clientId' | 'role'>,
  /** The file's identity + its paid / withheld pairs (never the heavy preview — audit H1). */
  slim: TrackerPayOnceInput,
  opts: { lockHeld?: boolean } = {},
): Promise<string | null> {
  const run: RunRelease = { paid: new Set(slim.paid), withheld: new Set(slim.withheld), fieldNames: {} };
  if (run.paid.size === 0) return null;
  const priors = await loadPriorReleases(db, user.clientId, slim.period, user);
  if (opts.lockHeld) await failStaleBuilds(db, user.clientId, priors); // MED-3
  const conflicts = findConflicts(priors, 'payoutReport', slim.fileKey, true);
  return conflicts.length ? refusalMessage(conflicts, slim.period, 'payoutReport', run) : null;
}

/** What the pay-once check of a client-format file needs — small, safe to cache (no workbook, no previews). */
export interface TrackerPayOnceInput {
  period: string;
  fileKey: string;
  /** "<outlet>\t<fieldId>" pairs the file pays / withheld for KYC. */
  paid: string[];
  withheld: string[];
}

export function payOnceInputOf(prep: Pick<TrackerPaymentPrep, 'release' | 'fileKey'>): TrackerPayOnceInput {
  const run = runReleaseOf(prep.release, 'payoutReport');
  return { period: prep.release.period, fileKey: prep.fileKey, paid: [...run.paid], withheld: [...run.withheld] };
}

/** The Compute page pre-check view (no file, nothing recorded). */
export interface TrackerPaymentCheck {
  formatName: string;
  period: string;
  /** The plain refusal when the file cannot be made at all (closed month / tracker refusal / no format). */
  refusal?: string;
  blockers: TrackerBlocker[];
  /** The pay-once refusal for this exact file (null = allowed). */
  alreadyPaid: string | null;
  reconciliation?: TrackerReconciliation;
  fileTotals?: TrackerPaymentPrep['fileTotals'];
  notes: { client: string[]; ops: string[] };
}

/** Ops heads-up with the file's data notes (the daily tracker's equivalent was removed 2026-12-14; this one kept pending owner). Never throws; returns an error text on failure. */
export async function sendPaymentNotesHeadsUp(
  prisma: PrismaService,
  msg91: Pick<Msg91Service, 'sendEmail'>,
  args: { clientLabel: string; clientId: string; month: string; notes: TrackerNote[]; requestedBy: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (!args.notes.length) return undefined;
  try {
    const { dailyDigest } = await loadReportRecipients(prisma);
    const internal = splitRecipientsByDomain(dailyDigest, allowedRecipientDomains(env.REPORTS_RECIPIENT_DOMAINS)).allowed;
    const to = internal.length ? internal : ['ops@gifsy.in'];
    const label = (n: TrackerNote) => (n.audience === 'client' ? '[also on the file] ' : '[ops only] ');
    const html =
      `<p><strong>The ${esc(args.clientLabel)} payment file (payout report) for ${esc(args.month)} was prepared</strong> ` +
      `(${esc(args.clientId)}; requested by ${esc(args.requestedBy)}) with ${args.notes.length} data note(s).</p>` +
      `<ul>${args.notes.map((n) => `<li>${esc(label(n) + n.text)}</li>`).join('')}</ul>`;
    const res = await msg91.sendEmail({ to, subject: `Payment file ${args.clientLabel} ${args.month}: ${args.notes.length} data note(s)`, html });
    return res.skipped ? 'data-notes heads-up not sent: SMTP not configured' : undefined;
  } catch (e) {
    return `data-notes heads-up not sent: ${(e as Error)?.message ?? String(e)}`;
  }
}

