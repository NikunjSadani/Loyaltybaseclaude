/// <reference types="vitest/globals" />
/** Wheel setup — conversions, readiness links, API refusals, upload wording. No screen. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { rupees } from '../../results/_lib/results-text';
import { codeError, istInput, istToIso, parseCount, parsePercent, parseRupees, percentInput, rupeesInput } from '../_lib/convert';
import { fixFor } from '../_lib/gaps';
import { failureOf, type Upload } from '../_lib/setup-api';
import { changeLines, missingRows, savedMobileText } from '../_lib/upload-text';

const value = (p: ReturnType<typeof parsePercent>) => (p.ok ? p.value : null);

describe('percent ↔ basis points', () => {
  it.each([['0', 0], ['0.01', 1], ['0.29', 29], ['1.15', 115], ['12.5', 1250], ['33.33', 3333], ['57.8%', 5780], [' 100 ', 10_000]])('%s → %i', (raw, bp) => expect(value(parsePercent(raw))).toBe(bp));
  it.each(['', '  ', '-1', '100.01', '12.345', '1,5', 'abc', '1e1', '.5'])('refuses "%s"', (raw) => expect(parsePercent(raw).ok).toBe(false));
  it('every one of the 10,001 possible chances survives the round trip', () => {
    for (let bp = 0; bp <= 10_000; bp++) if (value(parsePercent(percentInput(bp))) !== bp) throw new Error(String(bp));
  });
});

describe('rupees ↔ paise', () => {
  it.each([['1.1', 110], ['0.29', 29], ['1499.50', 149_950], ['₹1,00,000', 10_000_000], ['1,234.56', 123_456], ['8.41', 841], ['10000000', 1_000_000_000]])('%s → %i', (raw, paise) => expect(value(parseRupees(raw))).toBe(paise));
  it.each(['', '0', '0.00', '-5', '1.999', '1,5', '10000000.01', 'ten'])('refuses "%s"', (raw) => expect(parseRupees(raw).ok).toBe(false));
  it('round trips', () => {
    for (let p = 1; p < 60_000; p += 7) if (value(parseRupees(rupeesInput(p))) !== p) throw new Error(String(p));
    // The one format of setup and results: paise with two decimals, or none. Results send text.
    expect([12_345_650, '149950', 250_000, '5'].map(rupees)).toEqual(['₹1,23,456.50', '₹1,499.50', '₹2,500', '₹0.05']);
  });
});

it('counts are whole numbers', () => {
  expect(value(parseCount('1,000', 'Stock'))).toBe(1000);
  expect(value(parseCount('0', 'Stock'))).toBe(0);
  for (const raw of ['', '1.5', '-1', '1e3']) expect(parseCount(raw, 'Stock').ok).toBe(false);
  expect(parseCount('0', 'Spins', 1).ok).toBe(false);
});

it('dates are India time whatever the computer uses', () => {
  expect(istInput('2027-01-05T18:30:00.000Z')).toBe('2027-01-06T00:00');
  expect(istToIso('2027-01-06T00:00')).toEqual({ ok: true, iso: '2027-01-05T18:30:00.000Z' });
  expect(istToIso('')).toEqual({ ok: true, iso: null });
  for (const bad of ['2027-02-31T10:00', '2027-01-06', '0027-01-06T10:00']) expect(istToIso(bad)).toEqual({ ok: false });
});

it('campaign codes', () => {
  expect(codeError('diwali-27')).toBe(false);
  for (const c of ['a', '-ab', 'A1', 'a b', 'x'.repeat(41)]) expect(codeError(c)).toBeTruthy();
});

describe('where a gap is fixed', () => {
  const tiers = [{ id: 't1', name: 'Gold' }, { id: 't2', name: 'Gold Plus' }];
  const KNOWN: [gap: string, href: string | null][] = [
    ['This campaign is closed.', '/wheel/setup/c1'],
    ['Set a start date.', '/wheel/setup/c1#dates'],
    ['Set an end date.', '/wheel/setup/c1#dates'],
    ['The end date has passed.', '/wheel/setup/c1#dates'],
    ['The end must be after the start.', '/wheel/setup/c1#dates'],
    ['Add the terms and conditions.', '/wheel/setup/c1#terms'],
    ['Add the "OTP" message template.', '/wheel/setup/c1#messages'],
    ['Add the "claim submitted" message template.', '/wheel/setup/c1#messages'],
    ['Add at least one tier.', '/wheel/setup/c1/tiers#add-tier'],
    ['The outlet list is empty.', '/wheel/setup/c1/add'],
    ['Tier "Gold Plus" has no gift in stock.', '/wheel/setup/c1/tiers#gifts-t2'],
    ['Tier "Gold": the winner limits add up to 9, but only 4 gift(s) are in stock.', '/wheel/setup/c1/tiers#tier-t1'],
    ['Tier "Gold": 3 winner(s) have not chosen yet, but only 2 gift(s) are free.', '/wheel/setup/c1/tiers#gifts-t1'],
    ['Set a win chance and winner limit for tier "Gold", zone "North East".', '/wheel/setup/c1/tiers?tier=t1&zone=North+East#add-zone-t1'],
    ["The visitor's IP address cannot be trusted on this site yet, so look-up limits would not work. Ask the technical team.", null],
  ];
  it.each([...KNOWN, ['Something nobody has seen before.', '/wheel/setup/c1'] as [string, string]])('%s', (gap, href) => expect(fixFor(gap, 'c1', tiers).href).toBe(href));

  it('these are exactly the sentences the API sends: a new or reworded one must be given its link here', () => {
    const source = readFileSync(resolve(__dirname, '../../../../../../api/src/spin/core/switch-on.ts'), 'utf8');
    const sentences = [...source.matchAll(/gaps\.push\((`[^`]*`|'[^']*'|"[^"]*")\)/g)].map((m) => m[1].slice(1, -1));
    // One written in another way would otherwise be missed without a word.
    expect(sentences).toHaveLength(source.split('gaps.push(').length - 1);
    /** Names and numbers do not matter; everything else does. */
    const shape = (s: string) => s.replace(/\$\{[^}]*\}|"(Gold Plus|Gold|North East|OTP|claim submitted)"|\d+/g, (x) => (x.startsWith('"') ? '"#"' : '#'));
    expect([...new Set(KNOWN.map(([s]) => shape(s)))].sort()).toEqual([...new Set(sentences.map(shape))].sort());
    const templates = /REQUIRED_TEMPLATES[^=]*= \[([\s\S]*?)\n\];/.exec(source)![1];
    expect([...templates.matchAll(/\['\w+', '([^']+)'\]/g)].map((m) => m[1])).toEqual(['OTP', 'claim submitted']);
  });
});

describe('every refusal of the API', () => {
  const f = (status: number | undefined, details?: Record<string, unknown>) => failureOf({ ok: false, status, message: 'msg', details } as Parameters<typeof failureOf>[0]);
  it('is told apart', () => {
    expect(f(422, { code: 'REFUSED', reasons: ['a', 'b'] })).toEqual({ kind: 'refused', reasons: ['a', 'b'] });
    expect(f(409, { code: 'STALE' }).kind).toBe('stale');
    expect(f(409, { code: 'NEEDS_CONFIRMATION', confirm: 'confirm', unchosenWinners: 0 })).toMatchObject({ kind: 'confirm', unchosenWinners: 0 });
    expect(f(409, { code: 'BUSY' })).toEqual({ kind: 'other', message: 'msg' });
    expect(f(409, { code: 'MAYBE_SAVED' }).kind).toBe('unknown');
    expect(f(409)).toEqual({ kind: 'other', message: 'msg' });
    for (const s of [undefined, 200, 502]) expect(f(s).kind).toBe('unknown');
    expect(f(429)).toMatchObject({ kind: 'other', message: expect.stringContaining('Wait a minute') });
  });
});

describe('upload wording', () => {
  it('keeps "own 0%" and "the tier’s chance" apart, and says when only a hidden value changes', () => {
    expect(changeLines({ before: { winChanceBp: null }, after: { winChanceBp: 0 } }, [])).toEqual(['Win chance: the tier and zone’s chance → 0% (never wins)']);
    expect(changeLines({ before: { salesUserId: 'a' }, after: { salesUserId: 'b' } }, [])).toHaveLength(1);
  });
  it('a new outlet saved with another number than the file’s says which', () => {
    const r = { mobile: '9000000153', before: null, after: { mobile: '9000000053' } };
    expect(savedMobileText(r)).toBe('Mobile that will be used: 9000000053, not 9000000153 from the file.');
    expect(savedMobileText({ ...r, mobile: '9000000053' })).toBeNull();
    expect(savedMobileText({ ...r, after: null })).toBeNull();
  });
  it('rows that vanish are noticed', () => {
    const u = { rowsInFile: 10, blankRows: 2, outcomes: { NEW: 3, UPDATED: 1, UNCHANGED: 1, HELD: 1, REJECTED: 1, SKIPPED: 1 } } as Upload;
    expect(missingRows(u)).toBeNull();
    expect(missingRows({ ...u, rowsInFile: 11 })).toContain('only 10 are accounted for');
  });
});
