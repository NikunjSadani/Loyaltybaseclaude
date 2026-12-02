/* ─── Daily payout-tracker email — recipient-list helpers (Gifsy console client page) ──────────────────────────────
   Pure functions behind the "Daily payout-tracker email" editor:
     · extractAddresses — pull every address out of a pasted block (Outlook "Name <a@b.c>; …", plain comma /
       semicolon / newline lists, one per line, display names wrapped across lines) and list what is NOT an address;
     · planAdd          — what adding a paste to To / CC would do (new / already on the list / moved / invalid);
     · diffLists        — added / removed per list vs the saved lists (the pre-save review);
     · trackerSummary   — the header line ("On · 10:00 IST · Mon–Sat · 378 recipients").
   The email rule + normalisation (trim, lower-case) MIRROR the API (api/src/reports/payout-tracker/
   payout-tracker.config.ts checkTrackerRecipients) — the API re-validates every save and is the authority.
──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

/** Same pattern as the API's EMAIL_RE (applied after trim + lower-case). */
export const TRACKER_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const normaliseEmail = (s: string) => s.trim().toLowerCase();
export const isValidTrackerEmail = (s: string) => TRACKER_EMAIL_RE.test(normaliseEmail(s));

export interface ExtractResult {
  /** Valid addresses, normalised, first occurrence order, deduped. */
  addresses: string[];
  /** Entries that look like an attempt at an address but are not valid (shown verbatim, never dropped silently). */
  invalid: string[];
  /** Addresses that appeared more than once in the paste (each listed once). */
  repeated: string[];
}

/** Characters stripped from the ends of a bare token: brackets, quotes, trailing punctuation (e.g. "(a@b.com)."). */
const TRIM_RE = /^[\s()[\]{}'"`.:]+|[\s()[\]{}'"`.:]+$/g;
const cleanToken = (t: string) => t.replace(/^mailto:/i, '').replace(TRIM_RE, '');

/**
 * Extract every address from free text.
 *
 * Tokens: "quoted names", <angle addresses>, separators (; , whitespace / newlines) and words. A run of words with
 * no "@" is held as a possible DISPLAY NAME: an <angle address> that follows consumes it (so "Isha\nArora
 * <isha.arora@x.com>" and "Arora, Isha <…>" are one entry). Held words that are NOT followed by an angle address —
 * i.e. a ";" or a bare address comes next, or the text ends — are reported as invalid entries, so a mistyped
 * address with no "@" is never lost silently.
 */
export function extractAddresses(text: string): ExtractResult {
  const addresses: string[] = [];
  const invalid: string[] = [];
  const repeated: string[] = [];
  // Held words, in segments: a comma or a line break starts a new segment. If an <angle address> follows, ALL held
  // segments are its display name (a name may contain a comma or wrap across lines); otherwise each segment is
  // reported as its own invalid entry.
  let pending: string[][] = [[]];
  const pendingText = () => pending.map((s) => s.join(' ')).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const newSegment = () => { if (pending[pending.length - 1].length) pending.push([]); };

  const addValid = (email: string) => {
    if (addresses.includes(email)) { if (!repeated.includes(email)) repeated.push(email); }
    else addresses.push(email);
  };
  const flushPendingAsInvalid = () => {
    for (const seg of pending) {
      const words = seg.join(' ').replace(/\s+/g, ' ').trim();
      if (words) invalid.push(words);
    }
    pending = [[]];
  };

  const TOKEN_RE = /"[^"]*"?|<[^>]*>?|[;,]|\s+|[^\s;,<>"]+/g;
  for (const m of text.matchAll(TOKEN_RE)) {
    const tok = m[0];
    if (/^\s+$/.test(tok)) { if (/[\r\n]/.test(tok)) newSegment(); continue; }
    if (tok === ',') { newSegment(); continue; }
    if (tok === ';') { flushPendingAsInvalid(); continue; }
    if (tok.startsWith('"')) { // quoted display name
      const q = tok.replace(/"/g, '').trim();
      if (q) pending[pending.length - 1].push(q);
      continue;
    }
    if (tok.startsWith('<')) {
      const inner = cleanToken(tok.replace(/^<|>$/g, ''));
      const name = pendingText();
      pending = [[]];
      if (inner && isValidTrackerEmail(inner)) addValid(normaliseEmail(inner));
      else invalid.push(name ? `${name} <${inner}>` : `<${inner}>`);
      continue;
    }
    const word = cleanToken(tok);
    if (!word) continue;
    if (word.includes('@')) {
      flushPendingAsInvalid(); // words before a BARE address were not its display name
      if (isValidTrackerEmail(word)) addValid(normaliseEmail(word));
      else invalid.push(word);
    } else {
      pending[pending.length - 1].push(word);
    }
  }
  flushPendingAsInvalid();
  return { addresses, invalid, repeated };
}

export type ListName = 'to' | 'cc';
export const LIST_LABEL: Record<ListName, string> = { to: 'To', cc: 'CC' };

export interface AddPlan {
  /** Addresses that will be added to the target list. */
  toAdd: string[];
  /** Already on the target list — skipped. */
  alreadyPresent: string[];
  /** Adding to To an address that is in CC moves it (removed from CC). */
  movedFromCc: string[];
  /** Adding to CC an address that is already in To — skipped (an address is in one list only). */
  alreadyInTo: string[];
  invalid: string[];
  repeated: string[];
}

export function planAdd(text: string, target: ListName, to: string[], cc: string[]): AddPlan {
  const { addresses, invalid, repeated } = extractAddresses(text);
  const own = new Set(target === 'to' ? to : cc);
  const plan: AddPlan = { toAdd: [], alreadyPresent: [], movedFromCc: [], alreadyInTo: [], invalid, repeated };
  for (const a of addresses) {
    if (own.has(a)) plan.alreadyPresent.push(a);
    else if (target === 'cc' && to.includes(a)) plan.alreadyInTo.push(a);
    else {
      plan.toAdd.push(a);
      if (target === 'to' && cc.includes(a)) plan.movedFromCc.push(a);
    }
  }
  return plan;
}

export function applyPlan(plan: AddPlan, target: ListName, to: string[], cc: string[]): { to: string[]; cc: string[] } {
  if (target === 'to') {
    const moved = new Set(plan.movedFromCc);
    return { to: [...to, ...plan.toAdd], cc: cc.filter((a) => !moved.has(a)) };
  }
  return { to, cc: [...cc, ...plan.toAdd] };
}

const minus = (a: string[], b: string[]) => {
  const s = new Set(b);
  return a.filter((x) => !s.has(x));
};

export interface ListDiff {
  added: { to: string[]; cc: string[] };
  removed: { to: string[]; cc: string[] };
  /** True when the lists differ in any way (including order). */
  changed: boolean;
}

export function diffLists(saved: { to: string[]; cc: string[] }, draft: { to: string[]; cc: string[] }): ListDiff {
  const added = { to: minus(draft.to, saved.to), cc: minus(draft.cc, saved.cc) };
  const removed = { to: minus(saved.to, draft.to), cc: minus(saved.cc, draft.cc) };
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  return { added, removed, changed: !same(saved.to, draft.to) || !same(saved.cc, draft.cc) };
}

const DAY_SHORT = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** ISO weekdays → "Mon–Sat" for a consecutive run of 3+, else "Mon, Wed, Fri"; every day → "every day". */
export function formatDays(days: number[]): string {
  const d = [...new Set(days)].filter((n) => n >= 1 && n <= 7).sort((a, b) => a - b);
  if (d.length === 0) return 'no days';
  if (d.length === 7) return 'every day';
  const consecutive = d.every((n, i) => i === 0 || n === d[i - 1] + 1);
  if (consecutive && d.length >= 3) return `${DAY_SHORT[d[0]]}–${DAY_SHORT[d[d.length - 1]]}`;
  return d.map((n) => DAY_SHORT[n]).join(', ');
}

export interface TrackerView {
  slug: string;
  configured: boolean;
  enabled: boolean;
  recipients: string[];
  cc: string[];
  sendTimeIst: string;
  days: number[];
  sendOnHolidays: boolean;
  parseError: string | null;
  updatedAt: string | null;
  canEdit: boolean;
  maxTotalRecipients: number;
  lastChange: { byName: string; at: string } | null;
}

export interface TrackerSaveResult extends TrackerView {
  changed: boolean;
  added: { to: string[]; cc: string[] };
  removed: { to: string[]; cc: string[] };
  duplicatesRemoved: string[];
  ccAlsoInTo: string[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** "On · 10:00 IST · Mon–Sat · 378 recipients" | "Off · …" | "Not set up for this client". */
export function trackerSummary(v: Pick<TrackerView, 'configured' | 'enabled' | 'sendTimeIst' | 'days' | 'recipients' | 'cc'>): string {
  if (!v.configured) return 'Not set up for this client';
  const total = new Set([...v.recipients, ...v.cc]).size;
  return [v.enabled ? 'On' : 'Off', `${v.sendTimeIst} IST`, formatDays(v.days), plural(total, 'recipient')].join(' · ');
}

export { plural };
