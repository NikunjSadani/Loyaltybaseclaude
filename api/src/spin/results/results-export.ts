/**
 * Spin-the-Wheel results — the Excel file. It is built from the same shaped rows as the screens (results-rows.ts), so a
 * column a role may not see on screen cannot appear in its file. Every text cell and header goes through the shared
 * writer's formula-injection guard.
 */
import { PassThrough } from 'node:stream';
import type { SpinClaimStatus, SpinDetailsSource, SpinFulfilmentStatus } from '@prisma/client';
import { istDateKey, istDateTimeCell } from '../../common/ist-date';
import { createXlsxStreamWriter, type XlsxCell } from '../../common/xlsx-stream';
import type { deliveryRow, outletRow, winnerRow } from './results-rows';
import { summaryLines, type GiftLine, type SummaryLine } from './results-summary';

type OutletRow = ReturnType<typeof outletRow>;
type WinnerRow = ReturnType<typeof winnerRow> & { deliveries: ReturnType<typeof deliveryRow>[] };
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
/** Dispatch and outcome dates are days, stored without a time. */
const day = (d: Date | null | undefined) => (d ? istDateKey(d) : null);
const rupees = (paise: number | string | null | undefined) => (paise == null ? null : Number(paise) / 100);
const latest = (r: WinnerRow) => r.deliveries[r.deliveries.length - 1];
/** Every failed parcel, so a second attempt never hides the first. */
const failures = (r: WinnerRow) =>
  r.deliveries
    .filter((d) => d.outcome === 'FAILED')
    .map((d) => {
      const parcel = d.failedParcel === 'LOST' ? 'parcel lost' : d.failedParcel === 'RETURNED' ? 'parcel came back' : 'not yet known where the parcel is';
      return `Parcel ${d.attemptNo}, ${day(d.outcomeAt)}: ${d.outcomeNote || 'no reason recorded'} (${parcel})`;
    })
    .join('; ') || null;
const DELIVERY_COLUMNS: Column<WinnerRow>[] = [
  ['Delivery status', (r) => FULFILMENT_TEXT[r.fulfilmentStatus]],
  ['Parcels sent', (r) => r.deliveries.length],
  ['Courier (latest parcel)', (r) => latest(r)?.courier],
  ['Tracking number (latest parcel)', (r) => latest(r)?.trackingNumber],
  ['Sent on (latest parcel)', (r) => day(latest(r)?.dispatchedAt)],
  ['Delivered on', (r) => (latest(r)?.outcome === 'DELIVERED' ? day(latest(r)?.outcomeAt) : null)],
  ['Failed deliveries and why', failures],
];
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
  ['Gift value (Rs)', (r) => rupees(r.prizeValuePaise)],
  ['Gift chosen on (IST)', (r) => when(r.chosenAt)],
  ['Winner name', (r) => r.claimantName],
  ['Address', (r) => r.address],
  ['City', (r) => r.city],
  ['Address state', (r) => r.addressState],
  ['Pincode', (r) => r.pincode],
  ['Details submitted on (IST)', (r) => when(r.submittedAt)],
  ['Checked on (IST)', (r) => when(r.checkedAt)],
  ['Reason sent back', (r) => r.sentBackReason],
  ['Reason cancelled', (r) => r.cancelReason],
  ...DELIVERY_COLUMNS,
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
  gifts: GiftLine[];
  tierOrder: ReadonlyMap<string, number>;
}

const SUMMARY_COLUMNS: Column<SummaryLine>[] = [
  ['Split', (r) => r.split],
  ['Tier', (r) => r.tier],
  ['Zone', (r) => r.zone],
  ['Outlets', (r) => r.outletsListed],
  ['Outlets that have spun', (r) => r.outletsSpun],
  ['Spins given', (r) => r.spinsTotal],
  ['Spins used', (r) => r.spinsUsed],
  ['Spins unused', (r) => r.spinsUnused],
  ['Winners', (r) => r.wins],
  [CLAIM_TEXT.WON, (r) => r.notChosen],
  [CLAIM_TEXT.CHOSEN, (r) => r.chosen],
  [CLAIM_TEXT.SUBMITTED, (r) => r.submitted],
  [CLAIM_TEXT.CHECKED, (r) => r.checked],
  [CLAIM_TEXT.SENT_BACK, (r) => r.sentBack],
  [CLAIM_TEXT.FORFEITED, (r) => r.forfeited],
  [CLAIM_TEXT.CANCELLED, (r) => r.cancelled],
  ['Value of gifts chosen (Rs)', (r) => rupees(r.giftValuePaise)],
  ['Winners sent a gift', (r) => r.sent],
  ['Gifts delivered', (r) => r.delivered],
  ['Value of gifts delivered (Rs)', (r) => rupees(r.deliveredValuePaise)],
];

const GIFT_COLUMNS: Column<GiftLine>[] = [
  ['Tier', (r) => r.tier],
  ['Gift', (r) => r.gift],
  ['Gift value now (Rs)', (r) => rupees(r.valuePaise)],
  ['Loaded', (r) => r.loaded],
  ['Won', (r) => r.won],
  ['Winners sent this gift', (r) => r.sent],
  ['On the way', (r) => r.onTheWay],
  ['Delivered', (r) => r.delivered],
  ['Lost in delivery', (r) => r.lost],
  ['Winners waiting for a replacement', (r) => r.waiting],
  ['Left', (r) => r.left],
  ['Removed from the campaign', (r) => (r.retired ? 'Yes' : 'No')],
];

type AboutLine = [item: string, value: string | number];
const ABOUT_COLUMNS: Column<AboutLine>[] = [['Item', (r) => r[0]], ['Value', (r) => r[1]]];

type AddSheet = <R>(name: string, columns: Column<R>[], rows: R[], empty: string) => Promise<void>;
async function workbook(fill: (add: AddSheet) => Promise<void>): Promise<Buffer> {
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
  await fill(add);
  await file.finish();
  await ended;
  return Buffer.concat(chunks);
}

export function buildResultsXlsx(x: SpinExportInput): Promise<Buffer> {
  return workbook(async (add) => {
    await add('Outlets', [...OUTLET_COLUMNS, ...(x.gifsy ? GIFSY_OUTLET_COLUMNS : [])], x.outlets, 'No outlets match these filters.');
    await add('Winners', [...WINNER_COLUMNS, ...(x.gifsy ? GIFSY_WINNER_COLUMNS : [])], x.winners, 'No winners match these filters.');
    await add('Summary', SUMMARY_COLUMNS, summaryLines(x.outlets, x.winners, x.tierOrder), '');
    await add('Gift stock', GIFT_COLUMNS, x.gifts, 'This campaign has no gifts yet.');
    await add<AboutLine>(
      'About',
      ABOUT_COLUMNS,
      [
        ['Campaign', `${x.campaign.name} (${x.campaign.code})`],
        ['Downloaded (IST)', istDateTimeCell(x.now)],
        ['Filters', x.filters || 'None'],
        ['Outlets in this file', x.outlets.length],
        ['Winners in this file', x.winners.length],
        ['Summary sheet', x.filters ? 'Counts only the outlets and winners in this file (the filters apply).' : 'Counts every outlet and winner of the campaign.'],
        ['Gift stock sheet', 'Always the whole campaign. Filters do not apply to it.'],
        ['How the stock adds up', 'Loaded = Won + Lost in delivery - Winners waiting for a replacement + Left.'],
        ['Gift names and values', 'The Gift stock sheet shows them as they are in the set-up now. The other sheets show them as they were when the winner chose the gift.'],
        ['Left', 'Includes gifts kept for winners who have not chosen yet.'],
        ['Cancelled claims', 'Counted under Winners and Cancelled. Their gifts went back to the stock, so they are not in the values, the deliveries or the Gift stock sheet.'],
      ],
      '',
    );
  });
}

const PAN_FROM: Record<SpinDetailsSource, string> = { OUTLET: 'Entered by the outlet', GIFSY: 'Entered by Gifsy', KYC: 'Approved KYC' };
/** Never an empty cell: the CA must see at once that a PAN is not there, and why. */
const panCell = (r: WinnerRow) => r.panNumber || (r.panRemovedAt ? 'REMOVED (kept for the set time only)' : 'MISSING');

const CA_COLUMNS: Column<WinnerRow>[] = [
  ['Winner name', (r) => r.claimantName || (r.panRemovedAt ? 'REMOVED (kept for the set time only)' : 'NOT GIVEN YET')],
  ['PAN number', panCell],
  ['PAN from', (r) => (r.panNumber && r.panSource ? PAN_FROM[r.panSource] : null)],
  ['Details checked by Gifsy', (r) => (r.claimStatus === 'CHECKED' ? 'Yes' : 'No')],
  ['Outlet ID', (r) => r.outletCode],
  ['Outlet name', (r) => r.name],
  ['Mobile', (r) => r.mobile || null],
  ['Address', (r) => r.address],
  ['City', (r) => r.city],
  ['State', (r) => r.addressState],
  ['Pincode', (r) => r.pincode],
  ['Gift', (r) => r.prizeName],
  ['Gift value (Rs)', (r) => rupees(r.prizeValuePaise)],
  ['Won on (IST)', (r) => when(r.wonAt)],
  ['Claim status', (r) => CLAIM_TEXT[r.claimStatus]],
  ...DELIVERY_COLUMNS,
];

export async function buildCaXlsx(x: { campaign: { name: string; code: string }; now: Date; winners: WinnerRow[] }): Promise<{ buffer: Buffer; listed: number; panMissing: number }> {
  const count = (keep: (r: WinnerRow) => boolean) => x.winners.filter(keep).length;
  const listed = x.winners.filter((r) => r.prizeName != null && r.claimStatus !== 'CANCELLED');
  const panMissing = listed.filter((r) => !r.panNumber).length;
  const value = (rows: WinnerRow[]) => rupees(rows.reduce((n, r) => n + Number(r.prizeValuePaise ?? 0), 0))!;
  const delivered = listed.filter((r) => r.fulfilmentStatus === 'DELIVERED');
  const buffer = await workbook(async (add) => {
    await add('Winners', CA_COLUMNS, listed, 'No winner has chosen a gift yet.');
    await add<AboutLine>(
      'About',
      ABOUT_COLUMNS,
      [
        ['Campaign', `${x.campaign.name} (${x.campaign.code})`],
        ['Downloaded (IST)', istDateTimeCell(x.now)],
        ['Tax', 'NOT calculated. This file only lists the winners and their gifts.'],
        ['Gift value', 'As it was in the set-up when the winner chose the gift. Later changes in the set-up are not included.'],
        ['Winners in this file', listed.length],
        ['Value of their gifts (Rs)', value(listed)],
        ['Gifts delivered', delivered.length],
        ['Value of gifts delivered (Rs)', value(delivered)],
        ['Winners with NO PAN number', panMissing],
        ['Left out: gift not chosen yet', count((r) => r.claimStatus === 'WON')],
        ['Left out: forfeited, gift not chosen in time', count((r) => r.claimStatus === 'FORFEITED')],
        ['Left out: cancelled claims', count((r) => r.claimStatus === 'CANCELLED')],
        ['Private', 'This file has PAN numbers. Share it with the CA only.'],
      ],
      '',
    );
  });
  return { buffer, listed: listed.length, panMissing };
}
