/**
 * Spin-the-Wheel results — the Excel file. It is built from the same shaped rows as the screens (results-rows.ts), so a
 * column a role may not see on screen cannot appear in its file. Every text cell and header goes through the shared
 * writer's formula-injection guard.
 */
import { PassThrough } from 'node:stream';
import type { SpinClaimStatus, SpinFulfilmentStatus } from '@prisma/client';
import { istDateTimeCell } from '../../common/ist-date';
import { createXlsxStreamWriter, type XlsxCell } from '../../common/xlsx-stream';
import type { outletRow, winnerRow } from './results-rows';

type OutletRow = ReturnType<typeof outletRow>;
type WinnerRow = ReturnType<typeof winnerRow>;
type Column<R> = [header: string, cell: (r: R) => XlsxCell];

export const CLAIM_TEXT: Record<SpinClaimStatus, string> = {
  WON: 'Won, gift not chosen',
  CHOSEN: 'Gift chosen',
  SUBMITTED: 'Details submitted',
  CHECKED: 'Checked',
  SENT_BACK: 'Sent back for correction',
  FORFEITED: 'Forfeited (gift not chosen in time)',
  CANCELLED: 'Cancelled',
};
export const FULFILMENT_TEXT: Record<SpinFulfilmentStatus, string> = {
  NOT_SENT: 'Not sent',
  DISPATCHED: 'Dispatched',
  DELIVERED: 'Delivered',
  FAILED: 'Delivery failed',
};

const when = (d: Date | null) => (d ? istDateTimeCell(d) : null);
const percent = (bp: number | null | undefined) => (bp == null ? null : bp / 100);

type Identity = Pick<OutletRow, 'outletCode' | 'name' | 'mobile' | 'mobileProblem' | 'tier' | 'zoneName' | 'state' | 'salesPerson' | 'email' | 'casesPurchased'>;
const identityColumns = <R extends Identity>(): Column<R>[] => [
  ['Outlet ID', (r) => r.outletCode],
  ['Outlet name', (r) => r.name],
  ['Mobile', (r) => r.mobile || null],
  ['Mobile problem', (r) => r.mobileProblem],
  ['Tier', (r) => r.tier.name],
  ['Zone', (r) => r.zoneName],
  ['State', (r) => r.state],
  ['Email', (r) => r.email],
  ['Cases purchased', (r) => r.casesPurchased],
  ['Sales person', (r) => r.salesPerson?.name ?? 'Not mapped to anyone'],
  ['Sales person code', (r) => r.salesPerson?.employeeCode],
];

const OUTLET_COLUMNS: Column<OutletRow>[] = [
  ...identityColumns<OutletRow>(),
  ['Spins given', (r) => r.spinsTotal],
  ['Spins used', (r) => r.spinsUsed],
  ['Spins unused', (r) => r.spinsUnused],
  ['Won', (r) => (r.won ? 'Yes' : 'No')],
  ['Claim status', (r) => r.claimStatus && CLAIM_TEXT[r.claimStatus]],
  ['Gift', (r) => r.prizeName],
];
const GIFSY_OUTLET_COLUMNS: Column<OutletRow>[] = [
  ['Own win chance (%)', (r) => percent(r.ownWinChanceBp)],
  ['Spins lost because the outlet had already won', (r) => r.forcedLosses],
];

const WINNER_COLUMNS: Column<WinnerRow>[] = [
  ...identityColumns<WinnerRow>(),
  ['Won on (IST)', (r) => when(r.wonAt)],
  ['Claim status', (r) => CLAIM_TEXT[r.claimStatus]],
  ['Gift', (r) => r.prizeName],
  ['Gift value (Rs)', (r) => (r.prizeValuePaise == null ? null : Number(r.prizeValuePaise) / 100)],
  ['Gift chosen on (IST)', (r) => when(r.chosenAt)],
  ['Winner name', (r) => r.claimantName],
  ['Address', (r) => r.address],
  ['City', (r) => r.city],
  ['Address state', (r) => r.addressState],
  ['PIN code', (r) => r.pincode],
  ['Details submitted on (IST)', (r) => when(r.submittedAt)],
  ['Checked on (IST)', (r) => when(r.checkedAt)],
  ['Reason sent back', (r) => r.sentBackReason],
  ['Reason cancelled', (r) => r.cancelReason],
  ['Delivery status', (r) => FULFILMENT_TEXT[r.fulfilmentStatus]],
];
const GIFSY_WINNER_COLUMNS: Column<WinnerRow>[] = [
  ['PAN number', (r) => r.panNumber],
  ['PAN photo', (r) => (r.hasPanPhoto ? 'Yes' : 'No')],
  ['Re-check needed', (r) => (r.recheckNeeded ? 'Yes' : 'No')],
];

export interface SpinExportInput {
  gifsy: boolean;
  campaign: { name: string; code: string };
  filters: string;
  now: Date;
  outlets: OutletRow[];
  winners: WinnerRow[];
}

export async function buildResultsXlsx(x: SpinExportInput): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (b: Buffer) => chunks.push(b));
  const ended = new Promise<void>((resolve, reject) => {
    sink.on('end', resolve);
    sink.on('error', reject);
  });
  const file = createXlsxStreamWriter(sink);
  const add = async <R>(name: string, columns: Column<R>[], rows: R[], empty: string) => {
    const headers = columns.map(([h]) => h);
    const sheet = await file.addSheet(name, headers, { widths: headers.map((h) => Math.min(Math.max(h.length + 2, 14), 40)) });
    for (const r of rows) await sheet.addRow(columns.map(([, cell]) => cell(r)));
    if (!rows.length) await sheet.addRow([empty]);
  };
  await add('Outlets', [...OUTLET_COLUMNS, ...(x.gifsy ? GIFSY_OUTLET_COLUMNS : [])], x.outlets, 'No outlets match these filters.');
  await add('Winners', [...WINNER_COLUMNS, ...(x.gifsy ? GIFSY_WINNER_COLUMNS : [])], x.winners, 'No winners match these filters.');
  const about: [string, string | number][] = [
    ['Campaign', `${x.campaign.name} (${x.campaign.code})`],
    ['Downloaded (IST)', istDateTimeCell(x.now)],
    ['Filters', x.filters || 'None'],
    ['Outlets in this file', x.outlets.length],
    ['Winners in this file', x.winners.length],
  ];
  await add<[string, string | number]>('About', [['Item', (r) => r[0]], ['Value', (r) => r[1]]], about, '');
  await file.finish();
  await ended;
  return Buffer.concat(chunks);
}
