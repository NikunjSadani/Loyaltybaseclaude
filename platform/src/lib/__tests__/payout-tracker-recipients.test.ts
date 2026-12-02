/**
 * Daily payout-tracker email — paste extraction, add plans, review diff, header summary.
 * Run: npx vitest run src/lib/__tests__/payout-tracker-recipients.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  applyPlan, diffLists, extractAddresses, formatDays, planAdd, trackerSummary,
} from '../payout-tracker-recipients';

describe('extractAddresses', () => {
  it("Outlook paste incl. a display name wrapped across lines (the owner's paste)", () => {
    const text = 'Rahul Sharma <Rahul.Sharma@bajajconsumer.com>; Isha \nArora <Isha.arora@bajajconsumer.com>; Vikas Kumar\n<vikas.kumar@bajajconsumer.com>;';
    expect(extractAddresses(text)).toEqual({
      addresses: ['rahul.sharma@bajajconsumer.com', 'isha.arora@bajajconsumer.com', 'vikas.kumar@bajajconsumer.com'],
      invalid: [],
      repeated: [],
    });
  });

  it('Outlook names with a comma (quoted or not) and Windows line breaks', () => {
    const text = '"Arora, Isha" <isha@b.com>;\r\nKumar, Vikas <vikas@b.com>; mailto:ravi@b.com';
    expect(extractAddresses(text).addresses).toEqual(['isha@b.com', 'vikas@b.com', 'ravi@b.com']);
    expect(extractAddresses(text).invalid).toEqual([]);
  });

  it('plain comma / semicolon / newline / space lists, trimmed and lower-cased', () => {
    expect(extractAddresses(' A@b.com, c@d.co ;e@f.in\ng@h.org  i@j.net').addresses)
      .toEqual(['a@b.com', 'c@d.co', 'e@f.in', 'g@h.org', 'i@j.net']);
  });

  it('one per line with blank lines', () => {
    expect(extractAddresses('a@b.com\n\n\nc@d.com\n').addresses).toEqual(['a@b.com', 'c@d.com']);
  });

  it('repeats inside the paste are added once and reported', () => {
    expect(extractAddresses('a@b.com; A@B.com; X <a@b.com>')).toEqual({ addresses: ['a@b.com'], invalid: [], repeated: ['a@b.com'] });
  });

  it('lists every invalid entry verbatim (bad address, no-@ entry, bad angle address) — nothing dropped silently', () => {
    const r = extractAddresses('good@b.com; not-an-email; x@y; Isha Arora <isha.arora@>; foo, bar@baz.com, ravi.bajaj.com');
    expect(r.addresses).toEqual(['good@b.com', 'bar@baz.com']);
    expect(r.invalid).toEqual(['not-an-email', 'x@y', 'Isha Arora <isha.arora@>', 'foo', 'ravi.bajaj.com']);
  });

  it('strips wrapping brackets / trailing punctuation around a bare address', () => {
    expect(extractAddresses('(a@b.com). [c@d.com]').addresses).toEqual(['a@b.com', 'c@d.com']);
  });

  it('empty / whitespace-only → nothing', () => {
    expect(extractAddresses('  \n ; , ')).toEqual({ addresses: [], invalid: [], repeated: [] });
  });
});

describe('planAdd / applyPlan', () => {
  const to = ['a@b.com', 'b@b.com'];
  const cc = ['c@b.com'];

  it('To: new ones added, existing skipped, a CC address moves to To', () => {
    const plan = planAdd('a@b.com; new@b.com; c@b.com; bad', 'to', to, cc);
    expect(plan).toMatchObject({ toAdd: ['new@b.com', 'c@b.com'], alreadyPresent: ['a@b.com'], movedFromCc: ['c@b.com'], invalid: ['bad'] });
    expect(applyPlan(plan, 'to', to, cc)).toEqual({ to: ['a@b.com', 'b@b.com', 'new@b.com', 'c@b.com'], cc: [] });
  });

  it('CC: an address already in To is skipped (one list only)', () => {
    const plan = planAdd('a@b.com, c@b.com, d@b.com', 'cc', to, cc);
    expect(plan).toMatchObject({ toAdd: ['d@b.com'], alreadyPresent: ['c@b.com'], alreadyInTo: ['a@b.com'] });
    expect(applyPlan(plan, 'cc', to, cc)).toEqual({ to, cc: ['c@b.com', 'd@b.com'] });
  });

  it('a 78-of-80 overlap paste reports 78 already on the list', () => {
    const existing = Array.from({ length: 300 }, (_, i) => `u${i}@b.com`);
    const paste = [...existing.slice(0, 78), 'n1@b.com', 'n2@b.com'].map((e, i) => `Person ${i} <${e.toUpperCase()}>`).join('; ');
    const plan = planAdd(paste, 'to', existing, []);
    expect(plan.alreadyPresent).toHaveLength(78);
    expect(plan.toAdd).toEqual(['n1@b.com', 'n2@b.com']);
  });
});

describe('diffLists', () => {
  it('added / removed per list', () => {
    expect(diffLists({ to: ['a', 'b'], cc: ['c'] }, { to: ['a', 'd'], cc: ['c', 'b'] })).toEqual({
      added: { to: ['d'], cc: ['b'] }, removed: { to: ['b'], cc: [] }, changed: true,
    });
  });
  it('unchanged → changed false', () => {
    expect(diffLists({ to: ['a'], cc: [] }, { to: ['a'], cc: [] }).changed).toBe(false);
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
