// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Scratch payments helpers (owner 2026-12-03, Q6 / Q11): the "rows not applied" workbook is an ERROR REPORT for a part
 * that could not be saved (part number, every row, the problem card + reason, a "Parts not saved" sheet) and stays
 * formula-injection safe; the "voided outside scratch" narration hint.
 * Run: npx vitest run src/lib/scratch/__tests__/payments.test.ts
 */
import { describe, it, expect, vi } from 'vitest';
import * as XLSX from 'xlsx';
import {
  buildNotAppliedWorkbook,
  dayWords,
  isConnectionCut,
  nothingApplied,
  notAppliedDownloadLabel,
  outcomeUnknown,
  partialNotAppliedNote,
  previewCapNote,
  unknownOutcomeWhy,
  progressErrorText,
  progressHeading,
  progressText,
  scratchPaymentsApi,
  voidedOutsideHint,
  type PayoutImportPart,
  type PayoutSkippedRow,
} from '../payments';

const read = (buf: ArrayBuffer) => {
  const wb = XLSX.read(buf, { type: 'array' });
  return Object.fromEntries(wb.SheetNames.map((n) => [n, XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[n], { defval: '' })]));
};

describe('buildNotAppliedWorkbook — error report', () => {
  const rows: PayoutSkippedRow[] = [
    { rowNumber: 3, cardNumber: 'PL-AMB', ref: 'SC-3', status: 'PAID', kind: 'REFUSED', code: 'PART_FAILED', part: 2, problemCard: true, reason: 'Not applied — THIS card stopped part 2 of 2: 194R: ambiguous.' },
    { rowNumber: 2, cardNumber: 'PL-OK', ref: 'SC-2', status: 'PAID', kind: 'REFUSED', code: 'PART_FAILED', part: 2, problemCard: false, reason: 'Not applied — because of PL-AMB (row 3).' },
    { rowNumber: 5, cardNumber: '=HYPERLINK("x")', ref: '+1', status: 'PAID', kind: 'REFUSED', reason: '@SUM(A1)' },
  ];
  const parts: PayoutImportPart[] = [
    { part: 1, redemptions: 1, rows: 1, applied: 1, ok: true, error: null, rowNumbers: [] },
    { part: 2, redemptions: 2, rows: 2, applied: 0, ok: false, error: '194R could not be recorded', rowNumbers: [2, 3], problems: [{ rowNumber: 3, cardNumber: 'PL-AMB', reason: '194R: ambiguous.' }] },
  ];

  it('each row carries its part + whether it is the problem card; a second sheet lists every failed part with ALL its rows', () => {
    const s = read(buildNotAppliedWorkbook(rows, [{ rowNumber: 4, cardNumber: 'PL-NS' }], parts));
    expect(s['Not applied'].map((r) => [r['Row in file'], r['Card number'], r.Result, r.Part, r['Problem card']])).toEqual([
      [2, 'PL-OK', 'Not applied (part not saved)', 2, 'no'],
      [3, 'PL-AMB', 'Not applied (part not saved)', 2, 'YES — fix this row'],
      [4, 'PL-NS', 'No status', '', ''],
      [5, "'=HYPERLINK(\"x\")", 'Refused', '', ''],
    ]);
    expect(s['Parts not saved']).toEqual([{ Part: 2, 'Rows in this part (not applied)': '2, 3', 'Problem card': 'PL-AMB', 'Problem row': 3, Reason: '194R: ambiguous.' }]);
  });

  it('formula-safe: a cell starting with = + - @ is written as text', () => {
    const s = read(buildNotAppliedWorkbook(rows));
    const bad = s['Not applied'].find((r) => String(r['Card number']).includes('HYPERLINK'))!;
    expect(String(bad['Card number']).startsWith('=')).toBe(false);
    expect(String(bad.Reason).startsWith('@')).toBe(false);
    expect(Object.keys(s)).toEqual(['Not applied']); // no failed part ⇒ no second sheet
  });

  it('a failed part that named no card still lists its rows and the error', () => {
    const s = read(buildNotAppliedWorkbook([], [], [{ part: 1, redemptions: 1, rows: 2, applied: 0, ok: false, error: 'the database did not accept it', rowNumbers: [7, 8] }]));
    expect(s['Parts not saved']).toEqual([{ Part: 1, 'Rows in this part (not applied)': '7, 8', 'Problem card': '', 'Problem row': '', Reason: 'the database did not accept it' }]);
  });
});

describe('background apply helpers', () => {
  const base = { state: 'RUNNING' as const, finished: false, partsTotal: 12, partsDone: 3, partsFailed: 0, applied: 1500 };

  it('progressText: waiting / reading / parts saved + cards updated', () => {
    expect(progressText({ ...base, state: 'QUEUED', partsTotal: null, partsDone: 0, applied: 0 })).toBe('Waiting to start…');
    expect(progressText({ ...base, partsTotal: null, partsDone: 0, applied: 0 })).toBe('Reading the file…');
    expect(progressText(base)).toBe('3 of 12 parts saved · 1,500 cards updated');
    expect(progressText({ ...base, partsTotal: 1, partsDone: 1, applied: 1, finished: true, state: 'DONE' })).toBe('1 of 1 part saved · 1 card updated');
    expect(progressText({ ...base, partsTotal: null, partsDone: 0, applied: 0, finished: true, state: 'NOT_STARTED' })).toBe('0 cards updated');
  });

  it('isConnectionCut: no reply / a gateway page = cut; a 503 or 409 with the server’s own message = a real answer', () => {
    expect(isConnectionCut({ ok: false })).toBe(true);
    expect(isConnectionCut({ ok: false, status: 524, message: 'Something went wrong (error 524). Please try again.' })).toBe(true);
    expect(isConnectionCut({ ok: false, status: 503, message: 'Background files are switched off right now.' })).toBe(false);
    expect(isConnectionCut({ ok: false, status: 409, message: 'A payment result import is already running for this campaign.' })).toBe(false);
  });

  it('audit 2026-12-03 (C): "nothing was applied" only for an apply that never started and saved no part', () => {
    const p = { state: 'STOPPED' as const, finished: true, partsTotal: 4, partsDone: 2, partsFailed: 0, applied: 900, error: null as string | null, issue: null };
    expect(nothingApplied({ state: 'NOT_STARTED', partsDone: 0, applied: 0 })).toBe(true);
    expect(nothingApplied({ state: 'QUEUED', partsDone: 0, applied: 0 })).toBe(true);
    expect(nothingApplied({ state: 'RUNNING', partsDone: 0, applied: 0 })).toBe(false);
    expect(nothingApplied({ state: 'NOT_STARTED', partsDone: 1, applied: 500 })).toBe(false);
    // A takeover's stale engine text never says "nothing applied" once parts were saved.
    expect(progressErrorText({ ...p, state: 'RUNNING', error: 'A payment result import is already running — nothing from your file was applied.' })).toBe(
      'The apply ended early: 2 of 4 parts saved · 900 cards updated — they stay applied. Upload the same file again to apply the rest; rows already applied show as “already done”.',
    );
    expect(progressErrorText({ ...p, state: 'NOT_STARTED', partsTotal: null, partsDone: 0, applied: 0, error: 'This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again.' })).toMatch(/nothing was applied/);
    expect(progressErrorText({ ...p, error: 'The background apply stopped part-way (x). 900 cards already applied stay applied.' })).toMatch(/stay applied/);
    expect(progressErrorText(p)).toBeNull();
    expect(progressHeading({ ...p })).toEqual({ heading: 'The apply stopped part-way', tone: 'warn' });
    expect(progressHeading({ ...p, state: 'DONE', error: 'All parts applied; the report file could not be written — open Payments for the summary.' })).toEqual({ heading: 'The result file is applied', tone: 'warn' });
    expect(progressHeading({ ...p, state: 'DONE' })).toEqual({ heading: 'The result file is applied', tone: 'ok' });
    expect(progressHeading({ ...p, state: 'QUEUED', partsDone: 0, applied: 0, issue: 'DID_NOT_START', error: 'x' })).toEqual({ heading: 'The apply did not start', tone: 'error' });
    expect(progressHeading({ ...p, state: 'RUNNING', error: 'interrupted' })).toEqual({ heading: 'The apply was interrupted part-way', tone: 'error' });
    expect(progressHeading({ ...p, state: 'RUNNING', finished: false, issue: 'INTERRUPTED' })).toEqual({ heading: 'The apply was interrupted — restarting', tone: 'warn' });
    expect(progressHeading(null)).toEqual({ heading: 'Applying in the background', tone: 'running' });
  });

  it('previewCapNote', () => {
    expect(previewCapNote(500, 1234)).toBe('Showing the first 500 of 1,234 — the full list is in the result report after you apply (the counts are complete).');
  });

  it('confirm returns the 202 body; importProgress GETs the progress URL', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const data = url.endsWith('/confirm')
        ? { importId: 'i1', exportRequestId: 'x1', message: 'Applying in the background.', background: true }
        : { importId: 'i/1', state: 'RUNNING' };
      return { ok: true, status: url.endsWith('/confirm') ? 202 : 200, json: async () => ({ success: true, data }) };
    }));
    try {
      const r = await scratchPaymentsApi.confirm('c1', new File(['b'], 'b.xlsx'), 'a'.repeat(64));
      expect(r).toEqual({ ok: true, data: { importId: 'i1', exportRequestId: 'x1', message: 'Applying in the background.', background: true } });
      const p = await scratchPaymentsApi.importProgress('c1', 'i/1');
      expect(p.ok).toBe(true);
      expect(calls).toEqual(['POST /api/scratch/campaigns/c1/payouts/import/confirm', 'GET /api/scratch/campaigns/c1/payouts/imports/i%2F1/progress']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('UI audit 2026-12-04: unknown outcomes + capped not-applied download', () => {
  it('outcomeUnknown: only a real 4xx is a refusal', () => {
    expect(outcomeUnknown({ ok: false })).toBe(true);
    expect(outcomeUnknown({ ok: false, status: 0 })).toBe(true);
    expect(outcomeUnknown({ ok: false, status: 500 })).toBe(true);
    expect(outcomeUnknown({ ok: false, status: 524 })).toBe(true);
    expect(outcomeUnknown({ ok: false, status: 408 })).toBe(true);
    expect(outcomeUnknown({ ok: false, status: 200, message: 'The server reply was empty. Please refresh the page.' })).toBe(true); // a 2xx we could not read
    // an explicit success:false is a definite refusal, never "MAY have been created" (audit 2026-12-04)
    expect(outcomeUnknown({ ok: false, status: 200, message: 'No cards are ready to pay.' })).toBe(false);
    expect(outcomeUnknown({ ok: false, status: 400 })).toBe(false);
    expect(outcomeUnknown({ ok: false, status: 409 })).toBe(false);
    expect(unknownOutcomeWhy({ ok: false, message: "Couldn't reach the server. Check your connection and try again." })).toBe('no reply from the server');
    expect(unknownOutcomeWhy({ ok: false, status: 502, message: 'Something went wrong (error 502). Please try again.' })).toBe('Something went wrong (error 502)');
  });

  it('notAppliedDownloadLabel + the PARTIAL first sheet', () => {
    expect(notAppliedDownloadLabel(500, 500)).toBe('Download rows not applied');
    expect(notAppliedDownloadLabel(500, 2345)).toBe('Download first 500 of 2,345 rows not applied');
    const rows: PayoutSkippedRow[] = [{ rowNumber: 2, cardNumber: 'PL-2', kind: 'REFUSED', reason: 'bad' }];
    const s = XLSX.read(buildNotAppliedWorkbook(rows, [], [], { shown: 1, total: 900 }), { type: 'array' });
    expect(s.SheetNames).toEqual(['PARTIAL - read me', 'Not applied']);
    const note = XLSX.utils.sheet_to_json<string[]>(s.Sheets['PARTIAL - read me'], { header: 1 });
    expect(note[1][0]).toBe(partialNotAppliedNote(1, 900));
    expect(note[1][0]).toMatch(/only the first 1 of 900 rows not applied.*result report on Downloads after you apply/);
    expect(partialNotAppliedNote(1, 900, false)).toMatch(/no result report will be made/);
    // Not partial ⇒ no extra sheet.
    expect(XLSX.read(buildNotAppliedWorkbook(rows, [], [], { shown: 1, total: 1 }), { type: 'array' }).SheetNames).toEqual(['Not applied']);
    expect(previewCapNote(500, 900, false)).toMatch(/no result report will be made/);
  });
});

describe('copy helpers', () => {
  it('Q11 narration hint and DD/MM/YYYY day words', () => {
    expect(voidedOutsideHint('PL-1')).toBe('If you re-add this prize in Off-portal payments, start the narration with SCRATCH PL-1 so scratch can find it later.');
    expect(dayWords('2026-03-30')).toBe('30/03/2026');
  });
});
