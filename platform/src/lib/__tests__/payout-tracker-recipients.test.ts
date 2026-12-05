// @vitest-environment node
/**
 * Daily payout-tracker email — paste extraction, add/remove plans, review, re-apply, header summary.
 * Run: npx vitest run src/lib/__tests__/payout-tracker-recipients.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  applyAdd, applyRemove, buildReview, extractAddresses, formatDays, isValidTrackerEmail, normaliseEmail,
  planAdd, planRemove, reapplyChanges, trackerSummary,
} from '../payout-tracker-recipients';

const none = { invalid: [], repeated: [], ignoredNames: [] };

describe('extractAddresses — exact outputs', () => {
  it.each<[string, string, { addresses: string[]; invalid?: string[]; repeated?: string[]; ignoredNames?: string[] }]>([
    ["owner's Outlook paste with a display name wrapped across lines",
      'Rahul Sharma <Rahul.Sharma@bajajconsumer.com>; Isha \nArora <Isha.arora@bajajconsumer.com>; Vikas Kumar\n<vikas.kumar@bajajconsumer.com>;',
      { addresses: ['rahul.sharma@bajajconsumer.com', 'isha.arora@bajajconsumer.com', 'vikas.kumar@bajajconsumer.com'] }],
    ['Outlook names with a comma (quoted or not) + CRLF + mailto',
      '"Arora, Isha" <isha@b.com>;\r\nKumar, Vikas <vikas@b.com>; mailto:ravi@b.com',
      { addresses: ['isha@b.com', 'vikas@b.com', 'ravi@b.com'] }],
    ['plain comma / semicolon / newline / space lists',
      ' A@b.com, c@d.co ;e@f.in\ng@h.org  i@j.net',
      { addresses: ['a@b.com', 'c@d.co', 'e@f.in', 'g@h.org', 'i@j.net'] }],
    ['one per line with blank lines', 'a@b.com\n\n\nc@d.com\n', { addresses: ['a@b.com', 'c@d.com'] }],
    // MED-1
    ['[mailto:…] and (mailto:…) are unwrapped', '[mailto:a@b.com]; (mailto:C@D.com) <mailto:e@f.com>',
      { addresses: ['a@b.com', 'c@d.com', 'e@f.com'] }],
    // MED-2
    ['a host name with no @ before an angle address is INVALID, not part of the name', 'rahul.x.com, Sita <s@x.com>',
      { addresses: ['s@x.com'], invalid: ['rahul.x.com'] }],
    // MED-3
    ['Name (address); Name (address)', 'Rahul Jain (rahul@x.com); Sita Rao (sita@x.com)',
      { addresses: ['rahul@x.com', 'sita@x.com'] }],
    ['address (Name)', 'rahul@x.com (Rahul Jain)\nsita@x.com (Sita Rao)', { addresses: ['rahul@x.com', 'sita@x.com'] }],
    ['Excel rows: Name<TAB>address', 'Rahul Jain\trahul@x.com\nSita Rao\tsita@x.com\n', { addresses: ['rahul@x.com', 'sita@x.com'] }],
    ['an "@" inside a display name', 'Rahul @ Bajaj <r@x.com>', { addresses: ['r@x.com'] }],
    ['Excel with a header row → the header words are ignored as names', 'Name\tEmail\nRahul\trahul@x.com',
      { addresses: ['rahul@x.com'], ignoredNames: ['Name Email'] }],
    ['a name with no address is listed as ignored, never invalid', 'Isha Arora; a@b.com; Ravi Kumar',
      { addresses: ['a@b.com'], ignoredNames: ['Isha Arora', 'Ravi Kumar'] }],
    ['words before a comma, then a bare address → ignored names', 'foo, bar@baz.com', { addresses: ['bar@baz.com'], ignoredNames: ['foo'] }],
    // duplicates
    ['repeats inside the paste are added once and reported', 'a@b.com; A@B.com; X <a@b.com>', { addresses: ['a@b.com'], repeated: ['a@b.com'] }],
    ["'x@y' <x@y> is ONE address, not a repeat", "'x@y.com' <x@y.com>; z@y.com", { addresses: ['x@y.com', 'z@y.com'] }],
    ['x@y<mailto:x@y> is ONE address, not a repeat', 'x@y.com<mailto:x@y.com>', { addresses: ['x@y.com'] }],
    // invalid
    ['every invalid entry listed verbatim, once each', 'good@b.com; x@y; x@y; Isha Arora <isha.arora@>; ravi.bajaj.com; a..b@c.com',
      { addresses: ['good@b.com'], invalid: ['x@y', 'Isha Arora <isha.arora@>', 'ravi.bajaj.com', 'a..b@c.com'] }],
    ['wrapping punctuation around a bare address', '(a@b.com). [c@d.com]', { addresses: ['a@b.com', 'c@d.com'] }],
    ['an unterminated quote ends at ";" / "<" and never swallows the next address', '"Arora, Isha <isha@b.com>; "Ravi\nr@b.com',
      { addresses: ['isha@b.com', 'r@b.com'] }],
    ['zero-width characters are stripped', '​a@b.com‍; c﻿@d.com', { addresses: ['a@b.com', 'c@d.com'] }],
    ['empty / separators only', '  \n ; , ', { addresses: [] }],
  ])('%s', (_name, text, expected) => {
    expect(extractAddresses(text)).toEqual({ ...none, ...expected });
  });
});

describe('isValidTrackerEmail (mirror of the API rule)', () => {
  it.each(['Sunil.Kumar1@bajajconsumer.com', 'Rahul.K@bajajconsumer.com', 'ops+tracker@gifsy.in', 'x@mail.bajajconsumer.co.in', "o'neil@b.com"])(
    'accepts %s', (e) => expect(isValidTrackerEmail(e)).toBe(true),
  );
  it.each(['a,b@x.com', 'a;b@x.com', '"a"@x.com', 'a(b)@x.com', 'mailto:a@x.com', 'a\u0007@x.com', 'a..b@x.com', 'a.@x.com', '.a@x.com', 'a@x'])(
    'rejects %s', (e) => expect(isValidTrackerEmail(e)).toBe(false),
  );
  it('normalises zero-width + case + spaces', () => expect(normaliseEmail(' ​A@B.com﻿ ')).toBe('a@b.com'));
  it('strips word-joiner / soft-hyphen / LRM invisibles too', () =>
    expect(normaliseEmail(`a${String.fromCharCode(0x00ad)}@b.com${String.fromCharCode(0x2060)}${String.fromCharCode(0x200e)}`)).toBe('a@b.com'));
});

describe('planAdd / applyAdd', () => {
  const to = ['a@b.com', 'b@b.com'];
  const cc = ['c@b.com'];

  it('To: new ones added, existing skipped, a CC address moves to To, invalid + names reported', () => {
    const plan = planAdd('a@b.com; new@b.com; c@b.com; bad@x; Just A Name', 'to', to, cc);
    expect(plan).toMatchObject({ toAdd: ['new@b.com', 'c@b.com'], alreadyPresent: ['a@b.com'], movedFromCc: ['c@b.com'], invalid: ['bad@x'], ignoredNames: ['Just A Name'] });
    expect(applyAdd(plan, 'to', to, cc)).toEqual({ to: ['a@b.com', 'b@b.com', 'new@b.com', 'c@b.com'], cc: [] });
  });

  it('CC: an address already in To is skipped (one list only)', () => {
    const plan = planAdd('a@b.com, c@b.com, d@b.com', 'cc', to, cc);
    expect(plan).toMatchObject({ toAdd: ['d@b.com'], alreadyPresent: ['c@b.com'], alreadyInTo: ['a@b.com'] });
    expect(applyAdd(plan, 'cc', to, cc)).toEqual({ to, cc: ['c@b.com', 'd@b.com'] });
  });

  it('a 78-of-80 overlap paste reports exactly which 78 are already on the list', () => {
    const existing = Array.from({ length: 300 }, (_, i) => `u${i}@b.com`);
    const paste = [...existing.slice(0, 78), 'n1@b.com', 'n2@b.com'].map((e, i) => `Person ${i} <${e.toUpperCase()}>`).join('; ');
    const plan = planAdd(paste, 'to', existing, []);
    expect(plan.alreadyPresent).toEqual(existing.slice(0, 78));
    expect(plan.toAdd).toEqual(['n1@b.com', 'n2@b.com']);
  });
});

describe('planRemove / applyRemove (bulk remove)', () => {
  it('matched → removed; not on this list → listed (and whether it is on the other list); invalid + names reported', () => {
    const to = ['a@b.com', 'b@b.com', 'c@b.com'];
    const cc = ['d@b.com'];
    const plan = planRemove('A <A@b.com>; c@b.com; d@b.com; zz@b.com; bad@x; Some Name', 'to', to, cc);
    expect(plan).toEqual({
      kind: 'remove', toRemove: ['a@b.com', 'c@b.com'], notOnList: ['d@b.com', 'zz@b.com'], onOtherList: ['d@b.com'],
      invalid: ['bad@x'], repeated: [], ignoredNames: ['Some Name'],
    });
    expect(applyRemove(plan, 'to', to, cc)).toEqual({ to: ['b@b.com'], cc: ['d@b.com'] });
  });
  it('remove from CC', () => {
    const plan = planRemove('d@b.com', 'cc', ['a@b.com'], ['d@b.com', 'e@b.com']);
    expect(applyRemove(plan, 'cc', ['a@b.com'], ['d@b.com', 'e@b.com'])).toEqual({ to: ['a@b.com'], cc: ['e@b.com'] });
  });
});

describe('buildReview — from the current draft', () => {
  it('added / removed per list; moves shown as moves (not add + remove)', () => {
    expect(buildReview({ to: ['a', 'b'], cc: ['c'] }, { to: ['a', 'c', 'd'], cc: ['b'] })).toEqual({
      added: { to: ['d'], cc: [] }, removed: { to: [], cc: [] }, movedToTo: ['c'], movedToCc: ['b'], changed: true,
    });
  });
  it('an order-only difference is NOT a change', () => {
    expect(buildReview({ to: ['a', 'b'], cc: ['c'] }, { to: ['b', 'a'], cc: ['c'] }).changed).toBe(false);
  });
  it('a move undone (back to where it was) is no change', () => {
    expect(buildReview({ to: ['a'], cc: ['c'] }, { to: ['a'], cc: ['c'] }).changed).toBe(false);
  });
});

describe('reapplyChanges (after a 409)', () => {
  it('my adds / removes / moves land on top of the fresh lists; others’ changes are kept', () => {
    const loaded = { to: ['a', 'b'], cc: ['c'] };
    const draft = { to: ['a', 'c', 'mine'], cc: [] }; // removed b, moved c to To, added mine
    const fresh = { to: ['a', 'b', 'theirs'], cc: ['c', 'theirs-cc'] }; // someone else added theirs + theirs-cc
    expect(reapplyChanges(loaded, draft, fresh)).toEqual({ to: ['a', 'theirs', 'mine', 'c'], cc: ['theirs-cc'] });
  });
});

describe('formatDays / trackerSummary', () => {
  it('formats runs and gaps', () => {
    expect(formatDays([1, 2, 3, 4, 5, 6])).toBe('Mon–Sat');
    expect(formatDays([1, 2, 3, 4, 5, 6, 7])).toBe('every day');
    expect(formatDays([1, 3, 5])).toBe('Mon, Wed, Fri');
    expect(formatDays([6, 7])).toBe('Sat, Sun');
  });
  it('header line', () => {
    const recipients = Array.from({ length: 300 }, (_, i) => `t${i}@b.com`);
    const cc = Array.from({ length: 78 }, (_, i) => `c${i}@b.com`);
    expect(trackerSummary({ configured: true, enabled: true, sendTimeIst: '10:00', days: [1, 2, 3, 4, 5, 6], recipients, cc }))
      .toBe('On · 10:00 IST · Mon–Sat · 378 recipients');
    expect(trackerSummary({ configured: true, enabled: false, sendTimeIst: '09:30', days: [1], recipients: ['a@b.com'], cc: [] }))
      .toBe('Off · 09:30 IST · Mon · 1 recipient');
    expect(trackerSummary({ configured: false, enabled: false, sendTimeIst: '10:00', days: [], recipients: [], cc: [] }))
      .toBe('Not set up for this client');
  });
});
