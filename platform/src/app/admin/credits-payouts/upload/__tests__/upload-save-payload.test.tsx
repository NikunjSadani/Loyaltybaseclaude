/// <reference types="vitest/globals" />
/**
 * CUP — Credits upload: the "Confirm & Credit" save → confirm requests (memory-safety, 2026-11-14).
 *
 * Staging bug: the page POSTed EVERY parsed row (one per outlet × field, blanks included as
 * SKIP rows with a long skipReason). A Bajaj file of 6,517 outlets × 7 fields with only 2 values
 * became a ~12.7 MB body, the frontend proxy truncated it at 10 MB, and the admin saw
 * `SyntaxError: Unexpected token 'I', "Internal S"... is not valid JSON`.
 *
 * Covered (real parser + real .xlsx, only fetch / session / settings mocked):
 *  - CUP1: only the OK rows are posted, each row unchanged; totals + period exactly as before
 *  - CUP2: save failures (non-JSON / JSON 5xx, 413, non-JSON 200, network) → true, readable copy;
 *          nothing confirmed; Confirm & Credit stays available (no batch was created by us)
 *  - CUP3: a JSON 4xx save rejection shows the server's own message
 *  - CUP4: every POST-SAVE failure (non-JSON 502, network drop, JSON 4xx) → no way to save a
 *          second batch; "Retry confirm for CB-…" re-POSTs /confirm for the SAME id; Payout Status link
 *  - CUP5: retry answered "Batch is already CONFIRMED" → reported as already confirmed, no retry
 *  - CUP6: Upload Again + a fresh file clears the saved-batch state
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

// CUP1 builds + parses a real 6,517-outlet workbook (~4.4 s under full-suite load vs the 5 s default).
vi.setConfig({ testTimeout: 60_000 });
import * as XLSX from 'xlsx';
import type { CreditField } from '@/types';
import type { TemplateOutlet } from '@/lib/credits-payouts-template';
import { templateTitle } from '@/lib/credits-payouts-template';
import { previousMonth } from '@/lib/credits-upload-period';
import { parseCreditUpload } from '@/lib/credits-payouts-parser';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/admin/credits-payouts/upload',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/admin-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin-session')>();
  return {
    ...actual,
    useAdminSession: vi.fn(() => ({ role: 'CLIENT_ADMIN', clientId: 'bajaj', name: 'Admin', userId: 'u1' })),
  };
});

// Upload window always open (cutoff day 31) and caps high enough for the test values.
const CP = { monthCutoffDay: 31, safetyCapPoints: 50000, safetyCapInr: 100000, fourEyesEnabled: false, notifyEmails: [] };
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gifsy-settings')>();
  return { ...actual, getGifsySettings: vi.fn(() => ({ creditsPayouts: CP })) };
});

import CreditsPayoutsUploadPage from '../page';
import { CONFIRM_RECHECK } from '@/lib/credits-confirm-recheck';

/** The page uploads for the PREVIOUS calendar month — computed relative to now, never hardcoded. */
function expectedPeriod(): string {
  // The page defaults to last month in IST (the server's clock) — the same helper, never a hardcoded month.
  return previousMonth();
}

// ─── Fixture: N outlets × 7 fields, realistic id/name lengths ───────────────────────────────

const FIELD_NAMES = [
  'Visibility Incentive', 'Secondary Sales Bonus', 'Wholesale Payout', 'Display Contest',
  'Festive Scheme Reward', 'Range Selling Bonus', 'Consistency Reward',
];
const FIELDS: CreditField[] = FIELD_NAMES.map((name, i) => ({
  id: `cmhf${String(i).padStart(2, '0')}x9k2l0000abcdefgh`,
  name,
  isActive: true,
  isSeparatePayout: false,
  // WHOLESALER earns POINTS, SSS earns PAYOUT on every field.
  outletTypeAwards: { WHOLESALER: 'POINTS', SSS: 'PAYOUT' },
  createdAt: '2026-01-01T00:00:00.000Z',
  order: i + 1,
}));

function makeOutlets(n: number): TemplateOutlet[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `BJ${String(100000 + i)}`,
    name: `Shree Ganesh General Stores ${i}`,
    type: i % 2 === 0 ? 'WHOLESALER' : 'SSS',
    typeLabel: i % 2 === 0 ? 'Wholesaler' : 'Super Stockist',
  }));
}

/** Template-shaped workbook: row 0 title, row 1 headers, rows 2+ data. `values` = {outletIdx: {fieldIdx: value}}. */
function makeFile(outlets: TemplateOutlet[], values: Record<number, Record<number, number>>): File {
  const headers = ['Outlet ID', 'Outlet Name', ...FIELD_NAMES, ...FIELD_NAMES.map((n) => `${n} Narration`)];
  const aoa: (string | number)[][] = [[templateTitle(expectedPeriod())], headers];
  outlets.forEach((o, oi) => {
    const vals = FIELD_NAMES.map((_, fi) => values[oi]?.[fi] ?? '');
    const narrs = FIELD_NAMES.map((_, fi) => (values[oi]?.[fi] !== undefined ? 'Scheme credit' : ''));
    aoa.push([o.id, o.name, ...vals, ...narrs]);
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Upload');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const file = new File([buf], 'credits.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  // jsdom's File may lack arrayBuffer(); the page reads the file through it.
  Object.defineProperty(file, 'arrayBuffer', { value: async () => buf });
  return file;
}

// ─── fetch router ───────────────────────────────────────────────────────────────────────────

type Reply =
  | { kind: 'json'; status: number; body: unknown }
  | { kind: 'text'; status: number; text: string }
  | { kind: 'reject' };
const jsonReply = (body: unknown, status = 200): Reply => ({ kind: 'json', status, body });
/** A non-JSON reply (e.g. the proxy's plain-text "Internal Server Error"). */
const textReply = (status: number, text: string): Reply => ({ kind: 'text', status, text });
/** fetch() itself rejects (network drop / aborted). */
const networkDrop: Reply = { kind: 'reject' };

const CONFIRM_OK = jsonReply({
  success: true, data: { pointsCredited: 1, pointsCreditedTotal: 150, payoutEntriesCreated: 1, skipped: [] },
});
const SAVED = jsonReply({
  success: true,
  data: { id: 'b1', batchCode: 'CB-TEST-001', totalOutlets: 2, totalPoints: 150, totalPayoutPaise: 25000 },
});

let saveBodies: string[] = [];
/** GET /credits/batches/b1 replies (the auto re-check), consumed in order (the last repeats) — empty = unmocked (404). */
let batchGetReplies: Reply[] = [];
let batchGets = 0;
/** GET …/notifications replies, consumed in order (the last one repeats); empty = unmocked (404). */
let notifyReplies: Reply[] = [];
let confirmUrls: string[] = [];
let discardCalls: [string, string][] = [];

/** `confirms` are consumed in order, one per /confirm call (the last one repeats). */
function installFetch(outlets: TemplateOutlet[], save: Reply, confirms: Reply[] = [CONFIRM_OK]) {
  saveBodies = [];
  confirmUrls = [];
  discardCalls = [];
  const queue = [...confirms];
  const respond = (r: Reply) => {
    if (r.kind === 'reject') return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve({
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      statusText: r.status === 200 ? 'OK' : 'Error',
      json: async () => {
        if (r.kind === 'text') {
          throw new SyntaxError(`Unexpected token '${r.text[0]}', "${r.text.slice(0, 10)}"... is not valid JSON`);
        }
        return r.body;
      },
    } as unknown as Response);
  };

  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/credits/fields')) return respond(jsonReply({ success: true, data: FIELDS }));
    if (url.includes('/eligible-outlets')) return respond(jsonReply({ success: true, data: outlets }));
    // Server check of the points rows (every tenant): every outlet found + linked, its own wallet, ready.
    if (url.includes('/upload-preview')) {
      const { outletCodes } = JSON.parse(String(init?.body)) as { outletCodes: string[] };
      return respond(jsonReply({ success: true, data: {
        deductionsEnabled: false,
        outlets: outletCodes.map((c) => ({
          outletCode: c, found: true, linked: true, walletId: `W-${c}`, partnerId: `P-${c}`, balance: 0,
          heldOpeningBalance: null, ready: true, reason: null, code: null,
        })),
        priorDeductions: [],
      } }));
    }
    if (url.endsWith('/discard')) {
      discardCalls.push([url, String(init?.body)]);
      return respond(jsonReply({ success: true, data: { id: 'b1', status: 'DISCARDED' } }));
    }
    if (url.endsWith('/notifications') && notifyReplies.length > 0) {
      return respond(notifyReplies.length > 1 ? notifyReplies.shift()! : notifyReplies[0]);
    }
    if (url.endsWith('/credits/batches/b1') && !init?.method && batchGetReplies.length > 0) {
      batchGets++;
      return respond(batchGetReplies.length > 1 ? batchGetReplies.shift()! : batchGetReplies[0]);
    }
    if (url.endsWith('/confirm')) {
      confirmUrls.push(url);
      return respond(queue.length > 1 ? queue.shift()! : queue[0]);
    }
    if (url.endsWith('/credits/batches') && init?.method === 'POST') {
      saveBodies.push(String(init.body));
      return respond(save);
    }
    return respond(jsonReply({ success: false, error: `unmocked ${url}` }, 404));
  }) as unknown as typeof fetch;
}

async function uploadFile(container: HTMLElement, file: File) {
  await waitFor(() => expect(container.querySelector('input[type="file"]')).not.toBeNull());
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
  const btn = await screen.findByRole('button', { name: /Confirm & Credit/ }, { timeout: 15000 });
  // The blank cells are SKIPPED rows → "Before you confirm" needs its tick (owner rule: no silent skips).
  // Ticks made before the preview answer are reset by it (and disabled while it loads) → tick until enabled.
  await waitFor(() => {
    screen.queryByTestId('before-you-confirm')
      ?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      .forEach((b) => { if (!b.checked && !b.disabled) fireEvent.click(b); });
    expect(btn).toBeEnabled();
  }, { timeout: 15000 });
  return btn;
}

async function uploadAndConfirm(file: File) {
  const utils = render(<CreditsPayoutsUploadPage />);
  fireEvent.click(await uploadFile(utils.container, file));
  return utils;
}

// Two values in the whole file: outlet 0 (WHOLESALER) field 0 = 150 pts; outlet 1 (SSS) field 2 = ₹250.
const TWO_VALUES = { 0: { 0: 150 }, 1: { 2: 250 } };
const NO_RAW_ERROR = /SyntaxError|not valid JSON|Unexpected token|TypeError|Failed to fetch/;

const SAVE_FAILED_GENERIC =
  "Couldn't save the batch — nothing was credited. If an unconfirmed batch from this attempt appears in Payout Status, ignore it and upload again.";
const SAVE_TOO_LARGE =
  'The upload was too large for the server — nothing was credited. Split the file into smaller uploads and try again.';
const CONFIRM_UNKNOWN =
  "Batch CB-TEST-001 was saved but we couldn't confirm whether it was credited. Check Payout Status: if it shows Confirmed, you're done; if it shows Pending Approval, use Retry confirm below. Do not upload this file again.";

describe('CUP — credits upload save request', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The re-check polls every 4 s in production; fast here (the unmocked GET answers 404 → "unknown" after 3 tries).
    Object.assign(CONFIRM_RECHECK, { intervalMs: 5, ceilingMs: 180_000, unknownTries: 3 });
    batchGetReplies = [];
    batchGets = 0;
    notifyReplies = [];
  });

  it('CUP1: 6,517 outlets × 7 fields with 2 values → posts only the 2 OK rows, unchanged, with identical totals', async () => {
    const outlets = makeOutlets(6517);
    const file = makeFile(outlets, TWO_VALUES);
    installFetch(outlets, SAVED);

    await uploadAndConfirm(file);
    expect(await screen.findByText('Credits confirmed successfully', {}, { timeout: 15000 })).toBeInTheDocument();

    expect(saveBodies).toHaveLength(1);
    const sent = JSON.parse(saveBodies[0]);

    // What the page used to send, built from the same parse (the old `rows: parseResult.rows`).
    const parsed = parseCreditUpload(await file.arrayBuffer(), {
      fields: FIELDS, outlets, month: expectedPeriod(), safetyCapPoints: CP.safetyCapPoints, safetyCapInr: CP.safetyCapInr,
    });
    expect(parsed.rows).toHaveLength(6517 * 7);
    const okRows = parsed.rows.filter((r) => r.status === 'OK');
    const before = JSON.stringify({
      period: expectedPeriod(),
      totalOutlets: new Set(okRows.map((r) => r.outletId)).size,
      totalPoints: parsed.summary.totalPoints,
      totalPayoutPaise: parsed.summary.totalPayoutPaise,
      rows: parsed.rows,
    });

    // Only the OK rows, each byte-identical to the parsed row (stored batch rows unchanged).
    expect(sent.rows).toHaveLength(2);
    expect(sent.rows).toEqual(JSON.parse(JSON.stringify(okRows)));
    expect(sent.rows.map((r: { outletId: string; fieldName: string; awardType: string; amount: number }) =>
      [r.outletId, r.fieldName, r.awardType, r.amount])).toEqual([
      ['BJ100000', 'Visibility Incentive', 'POINTS', 150],
      ['BJ100001', 'Wholesale Payout', 'PAYOUT', 25000],
    ]);

    // Period + totals exactly as before.
    expect(sent.period).toBe(expectedPeriod());
    expect(sent.totalOutlets).toBe(2);
    expect(sent.totalPoints).toBe(150);
    expect(sent.totalPayoutPaise).toBe(25000);
    expect({ ...sent, rows: undefined }).toEqual({ ...JSON.parse(before), rows: undefined });

    // Size: the old body blew through the 10 MB proxy cap; the new one is tiny.
    const beforeBytes = new TextEncoder().encode(before).length;
    const afterBytes = new TextEncoder().encode(saveBodies[0]).length;
    console.info(`[CUP1] save body before=${beforeBytes} bytes, after=${afterBytes} bytes`);
    expect(beforeBytes).toBeGreaterThan(10 * 1024 * 1024);
    expect(afterBytes).toBeLessThan(1024);
  }, 60000);

  it.each([
    ['a non-JSON 500 (proxy "Internal Server Error")', textReply(500, 'Internal Server Error'), SAVE_FAILED_GENERIC],
    ['a JSON 500 with an API error', jsonReply({ success: false, error: 'Database unavailable' }, 500),
      "Couldn't save the batch (Database unavailable) — nothing was credited. If an unconfirmed batch from this attempt appears in Payout Status, ignore it and upload again."],
    ['a plain-text 413', textReply(413, 'Payload Too Large'), SAVE_TOO_LARGE],
    ['a JSON 413', jsonReply({ statusCode: 413, message: 'request entity too large' }, 413), SAVE_TOO_LARGE],
    ['a 200 whose body is not JSON', textReply(200, '<html>'), SAVE_FAILED_GENERIC],
    ['a network drop (fetch rejects)', networkDrop, SAVE_FAILED_GENERIC],
  ])('CUP2: save gets %s → true readable message; nothing confirmed; Confirm & Credit still available', async (_l, save, msg) => {
    const outlets = makeOutlets(4);
    installFetch(outlets, save);
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(msg);
    expect(screen.queryByText(NO_RAW_ERROR)).toBeNull();
    expect(confirmUrls).toHaveLength(0);
    // No batch was created by us, so a normal retry is allowed (and there is no Retry-confirm).
    expect(screen.getByRole('button', { name: /Confirm & Credit/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Retry confirm/ })).toBeNull();
  });

  it('CUP3: a JSON 400 save rejection shows the server message (e.g. safety cap)', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, jsonReply({ success: false, error: 'Row for X exceeds the safety cap of 50000 points.' }, 400));
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    expect(await screen.findByRole('alert')).toHaveTextContent('Row for X exceeds the safety cap of 50000 points.');
    expect(await screen.findByRole('button', { name: /Confirm & Credit/ })).toBeEnabled();
  });

  // Re-audit 2026-12-21: the server re-checks every row against the CURRENT field settings / outlet master.
  const STALE = (msg: string, kinds: { fieldProblems?: string[]; outletProblems?: string[] } = {}) =>
    jsonReply({ success: false, error: msg, details: { code: 'UPLOAD_ROWS_STALE', fieldProblems: [], outletProblems: [], ...kinds } }, 400);
  const fieldsAndOutletsFetches = () => (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    .filter(([u]) => /\/credits\/fields|\/eligible-outlets/.test(String(u))).length;

  it('CUP3b: save refused — field settings changed → "reload this page and upload again", fields + outlets re-fetched', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, STALE('Field settings changed — reload this page and upload again. 1 row(s): X. Nothing was saved.', { fieldProblems: ['X'] }));
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/^Field settings changed — reload this page and upload again\. Nothing was saved\./);
    expect(screen.getByTestId('stale-rows-detail')).toHaveTextContent(/^Details: Field settings changed/);
    await waitFor(() => expect(fieldsAndOutletsFetches()).toBe(4)); // initial 2 + the re-fetch 2
    expect(confirmUrls).toHaveLength(0);
  });

  it('CUP3c: save refused — outlets not in the master → "remove the rows or add the outlets first", never "template"', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, STALE('These outlets aren\'t in the outlet master — remove the rows or add the outlets first. 1 row(s): Y. Nothing was saved.', { outletProblems: ['Y'] }));
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/^These outlets aren't in the outlet master — remove the rows or add the outlets first\. Nothing was saved\./);
    expect(alert).not.toHaveTextContent(/Field settings changed|template/);
  });

  it('CUP4c: confirm refused as stale → says to discard the old batch; "Discard batch" (with reason) discards it', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [STALE('Field settings changed — … Nothing was credited and this batch is still waiting.', { fieldProblems: ['X'] })]);
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      /^Field settings changed — reload this page and upload again\. Batch CB-TEST-001 was saved earlier but can't be confirmed — discard the old batch \(below\); nothing was credited or deducted\./,
    );
    await waitFor(() => expect(fieldsAndOutletsFetches()).toBe(4));
    fireEvent.click(screen.getByRole('button', { name: 'Discard batch CB-TEST-001' }));
    const dlg = screen.getByTestId('discard-batch-confirm');
    expect(dlg).toHaveTextContent(/Discard batch CB-TEST-001\? .*can never be confirmed/);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, discard CB-TEST-001' }));
    expect(await screen.findByTestId('discard-batch-error')).toHaveTextContent(/at least 3 characters/); // reason required
    expect(discardCalls).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: 'Field settings changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Yes, discard CB-TEST-001' }));
    expect(await screen.findByText(/Batch CB-TEST-001 was discarded — it will never be credited\./)).toBeInTheDocument();
    expect(discardCalls).toEqual([['/api/admin/credits/batches/b1/discard', JSON.stringify({ reason: 'Field settings changed' })]]);
    expect(screen.queryByRole('button', { name: /Retry confirm/ })).toBeNull();
  });

  it('CUP4d: confirm answered "Batch is already DISCARDED" → says so; no retry offered', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [jsonReply({ success: false, error: 'Batch is already DISCARDED' }, 400)]);
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    expect(await screen.findByRole('alert')).toHaveTextContent('Batch CB-TEST-001 was discarded — nothing was credited. Reload this page and upload the file again.');
    expect(screen.queryByRole('button', { name: /Retry confirm/ })).toBeNull();
  });

  it.each([
    ['a non-JSON 502', textReply(502, 'Bad Gateway'), CONFIRM_UNKNOWN],
    ['a network drop (fetch rejects)', networkDrop, CONFIRM_UNKNOWN],
    ['a JSON 400 (upload window closed)',
      jsonReply({ success: false, error: 'The upload window for this period has closed.' }, 400),
      "Batch CB-TEST-001 was saved but not confirmed: The upload window for this period has closed. Nothing has been credited yet. Once that's resolved, use Retry confirm below (or check Payout Status). Do not upload this file again."],
  ])('CUP4: batch saved, confirm gets %s → no second batch possible; Retry confirm re-posts the SAME id', async (_l, firstConfirm, msg) => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [firstConfirm, CONFIRM_OK]);
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));

    expect(await screen.findByRole('alert')).toHaveTextContent(msg);
    expect(screen.queryByText(NO_RAW_ERROR)).toBeNull();

    // Confirm & Credit (which would SAVE again) is gone; Retry confirm + Payout Status replace it.
    expect(screen.queryByRole('button', { name: /Confirm & Credit/ })).toBeNull();
    const retry = screen.getByRole('button', { name: 'Retry confirm for CB-TEST-001' });
    expect(screen.getByRole('link', { name: /Open Payout Status/ })).toHaveAttribute('href', '/admin/credits-payouts/status');

    fireEvent.click(retry);
    expect(await screen.findByText('Credits confirmed successfully')).toBeInTheDocument();

    expect(saveBodies).toHaveLength(1); // never a second batch
    expect(confirmUrls).toEqual([
      '/api/admin/credits/batches/b1/confirm',
      '/api/admin/credits/batches/b1/confirm',
    ]);
  });

  it('CUP4b: repeated post-save failures keep offering Retry confirm only (still one batch)', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [textReply(504, 'Gateway Timeout'), networkDrop, CONFIRM_OK]);
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));

    fireEvent.click(await screen.findByRole('button', { name: 'Retry confirm for CB-TEST-001' }));
    await waitFor(() => expect(confirmUrls).toHaveLength(2));
    const retry = await screen.findByRole('button', { name: 'Retry confirm for CB-TEST-001' });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(await screen.findByRole('alert')).toHaveTextContent(CONFIRM_UNKNOWN);
    expect(screen.queryByRole('button', { name: /Confirm & Credit/ })).toBeNull();

    fireEvent.click(retry);
    expect(await screen.findByText('Credits confirmed successfully')).toBeInTheDocument();
    expect(saveBodies).toHaveLength(1);
    expect(new Set(confirmUrls)).toEqual(new Set(['/api/admin/credits/batches/b1/confirm']));
  });

  it('CUP5: retry answered "Batch is already CONFIRMED" → reported as already confirmed, no more retries', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [
      textReply(502, 'Bad Gateway'),
      jsonReply({ success: false, error: 'Batch is already CONFIRMED' }, 400),
    ]);
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));

    fireEvent.click(await screen.findByRole('button', { name: 'Retry confirm for CB-TEST-001' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(
      'Batch CB-TEST-001 is already confirmed — its credits were applied when it was first confirmed. See Payout Status for what was credited. Do not upload this file again.',
    ));
    expect(screen.queryByRole('button', { name: /Retry confirm/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Confirm & Credit/ })).toBeNull();
    expect(await screen.findByRole('link', { name: /Open Payout Status/ })).toBeInTheDocument();
    expect(saveBodies).toHaveLength(1);
  });

  it('CUP6: Upload Again + a fresh file clears the saved batch (Confirm & Credit returns)', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [textReply(502, 'Bad Gateway')]);
    const { container } = await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    await screen.findByRole('button', { name: 'Retry confirm for CB-TEST-001' });

    fireEvent.click(screen.getByRole('button', { name: /Upload Again/ }));
    await uploadFile(container, makeFile(outlets, { 2: { 0: 75 } }));
    expect(screen.queryByRole('button', { name: /Retry confirm/ })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  // ── Incident 2026-12-23: the confirm returns at commit; outlet WhatsApp goes out in the background ──
  const notifySummary = (over: Record<string, unknown>) => jsonReply({ success: true, data: {
    total: 1, sent: 0, failed: 0, skipped: 0, pending: 1, done: false, tracked: true, channels: ['WHATSAPP'],
    byKind: { POINTS_CREDITED: { total: 1, sent: 0, failed: 0, skipped: 0, pending: 1 } },
    failures: [], skippedItems: [], oldestPendingAt: new Date().toISOString(), ...over,
  } });

  it('CUP7: confirm answers with notifications queued → "Confirmed — sending WhatsApp messages to 1 outlet", then the final summary', async () => {
    const { NOTIFY_POLL } = await import('../../_components/batch-notifications-progress');
    const saved = { ...NOTIFY_POLL };
    // Slow enough that the first (sending) state is observable under full-suite load.
    Object.assign(NOTIFY_POLL, { intervalMs: 400, errorIntervalMs: 400 });
    try {
      const outlets = makeOutlets(4);
      installFetch(outlets, SAVED, [jsonReply({
        success: true,
        data: { pointsCredited: 1, pointsCreditedTotal: 150, payoutEntriesCreated: 1, skipped: [], notifications: { queued: 1, pointsCredited: 1, pointsDeducted: 0 } },
      })]);
      notifyReplies = [
        notifySummary({}),
        notifySummary({
          sent: 0, failed: 1, pending: 0, done: true,
          byKind: { POINTS_CREDITED: { total: 1, sent: 0, failed: 1, skipped: 0, pending: 0 } },
          failures: [{ kind: 'POINTS_CREDITED', recipient: 'BJ100000 · Shree Ganesh', phoneLast4: '0041', reason: 'WhatsApp failed: MSG91 did not respond within 10s' }],
          oldestPendingAt: null,
        }),
      ];
      await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
      expect(await screen.findByText('Credits confirmed successfully')).toBeInTheDocument();
      expect(await screen.findByTestId('batch-notifications-headline')).toHaveTextContent('Confirmed — sending WhatsApp messages to 1 outlet owner');
      expect(screen.getByTestId('batch-notifications-counts')).toHaveTextContent('0 sent · 0 failed · 0 not sent · 1 waiting');
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
      // Polls until done → the final summary with the failure listed (never silent) + downloadable.
      await waitFor(() => expect(screen.getByTestId('batch-notifications-headline')).toHaveTextContent('Confirmed — WhatsApp messages finished: 0 sent · 1 failed'), { timeout: 5000 });
      const problems = screen.getByTestId('batch-notifications-problems');
      expect(problems).toHaveTextContent('1 message failed');
      expect(problems).toHaveTextContent('Failed · BJ100000 · Shree Ganesh · ••••0041');
      expect(problems).toHaveTextContent('WhatsApp failed: MSG91 did not respond within 10s');
      expect(screen.getByRole('button', { name: /Download list/ })).toBeInTheDocument();
    } finally {
      Object.assign(NOTIFY_POLL, saved);
    }
  });

  it.each([
    ['a proxy timeout (non-JSON 524)', textReply(524, 'A timeout occurred')],
    ['a network drop', networkDrop],
  ])('CUP8: confirm reply lost (%s) but the batch IS confirmed → auto-check shows success, never the scary message', async (_l, lost) => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [lost]);
    batchGetReplies = [jsonReply({ success: true, data: { id: 'b1', status: 'CONFIRMED', pointsCreditedTotal: 150, notApplied: [], acknowledged: [] } })];
    notifyReplies = [notifySummary({ sent: 1, pending: 0, done: true, oldestPendingAt: null,
      byKind: { POINTS_CREDITED: { total: 1, sent: 1, failed: 0, skipped: 0, pending: 0 } } })];
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    expect(await screen.findByText('Credits confirmed successfully')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-recovered')).toHaveTextContent(/checked the batch with the server: it is Confirmed · 150 pts credited/);
    expect(screen.queryByText(/couldn't confirm whether it was credited/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry confirm/ })).toBeNull();
    expect(batchGets).toBe(1);
    expect(confirmUrls).toHaveLength(1);
    expect(await screen.findByTestId('batch-notifications-headline')).toHaveTextContent('WhatsApp messages finished: 1 sent');
  });

  it('CUP9: reply lost; TWO consecutive "waiting + no confirm running" readings → "not confirmed yet" + Retry (never "NOT credited")', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [networkDrop, CONFIRM_OK]);
    const idle = jsonReply({ success: true, data: { id: 'b1', status: 'PENDING_CONFIRM', confirmInProgress: false, probeStatus: 'PENDING_CONFIRM' } });
    // in progress → idle → idle: the in-progress reading resets the count; two idle readings in a row are needed.
    batchGetReplies = [idle, jsonReply({ success: true, data: { id: 'b1', status: 'PENDING_CONFIRM', confirmInProgress: true, probeStatus: null } }), idle, idle];
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Batch CB-TEST-001: not confirmed yet — no confirm is running right now (checked twice). Press Retry confirm below (a batch can never be credited twice). Do not upload this file again.',
    );
    expect(alert).not.toHaveTextContent(/NOT credited|Nothing has been credited/);
    expect(batchGets).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: 'Retry confirm for CB-TEST-001' }));
    expect(await screen.findByText('Credits confirmed successfully')).toBeInTheDocument();
    expect(saveBodies).toHaveLength(1);
  });

  it('CUP10: reply lost while the confirm is STILL running → "still being processed — don\'t retry yet", keeps checking, then success', async () => {
    Object.assign(CONFIRM_RECHECK, { intervalMs: 150 });
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [textReply(524, 'A timeout occurred')]);
    const inProgress = jsonReply({ success: true, data: { id: 'b1', status: 'PENDING_CONFIRM', confirmInProgress: true } });
    batchGetReplies = [inProgress, inProgress, inProgress,
      jsonReply({ success: true, data: { id: 'b1', status: 'CONFIRMED', pointsCreditedTotal: 150, notApplied: [] } })];
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    expect(await screen.findByTestId('confirm-rechecking')).toHaveTextContent("Batch CB-TEST-001 is still being processed — don't retry yet.");
    // The only action on screen is the in-flight confirm button, disabled — no retry while it runs.
    expect(screen.getByRole('button', { name: 'Confirming…' })).toBeDisabled();
    expect(await screen.findByText('Credits confirmed successfully', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(batchGets).toBe(4);
    expect(confirmUrls).toHaveLength(1);
  });

  it('CUP12: the status read UNDER the probe wins — row read PENDING but probe read CONFIRMED → success', async () => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [networkDrop]);
    batchGetReplies = [jsonReply({ success: true, data: { id: 'b1', status: 'PENDING_CONFIRM', confirmInProgress: false, probeStatus: 'CONFIRMED' } })];
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    expect(await screen.findByText('Credits confirmed successfully')).toBeInTheDocument();
    expect(batchGets).toBe(1);
  });

  it.each([
    ['the race reply "Batch already confirmed"', 'Batch already confirmed'],
    ['"Batch is already CONFIRMED"', 'Batch is already CONFIRMED'],
  ])('CUP11: retry answered %s → re-checks and shows the confirmed result + message progress (not a warning)', async (_l, err) => {
    const outlets = makeOutlets(4);
    installFetch(outlets, SAVED, [textReply(502, 'Bad Gateway'), jsonReply({ success: false, error: err }, 400)]);
    // First re-check (after the 502) can't read the batch; the second (after "already confirmed") sees CONFIRMED.
    batchGetReplies = [jsonReply({ success: false }, 500), jsonReply({ success: false }, 500), jsonReply({ success: false }, 500),
      jsonReply({ success: true, data: { id: 'b1', status: 'CONFIRMED', pointsCreditedTotal: 150, notApplied: [] } })];
    notifyReplies = [jsonReply({ success: true, data: { total: 1, sent: 1, failed: 0, skipped: 0, pending: 0, done: true, tracked: true,
      channels: ['WHATSAPP'], resendable: 0, itemsTruncated: false, byKind: { POINTS_CREDITED: { total: 1, sent: 1, failed: 0, skipped: 0, pending: 0 } },
      failures: [], skippedItems: [], oldestPendingAt: null } })];
    await uploadAndConfirm(makeFile(outlets, TWO_VALUES));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry confirm for CB-TEST-001' }));
    expect(await screen.findByText('Credits confirmed successfully')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-recovered')).toHaveTextContent(/it is Confirmed · 150 pts credited/);
    expect(await screen.findByTestId('batch-notifications-headline')).toHaveTextContent('WhatsApp messages finished: 1 sent');
    expect(screen.queryByText(/is already confirmed — its credits were applied/)).toBeNull();
  });
});
