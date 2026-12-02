/* ─── Daily payout-tracker email — recipient-list helpers ────────────────────────────────────────────────────────
   Pure functions behind the "Daily payout-tracker email" editor (Gifsy console client page + client admin Settings):
     · extractAddresses — pull every address out of a pasted block and say what else was in it;
     · planAdd / planRemove — what adding / removing a paste on To or CC would do;
     · buildReview      — added / removed / moved per list vs the saved lists (the pre-save review);
     · reapplyChanges   — after a 409: my changes re-applied on top of the fresh lists;
     · trackerSummary   — the header line ("On · 10:00 IST · Mon–Sat · 378 recipients").
   The email rule + normalisation MIRROR the API (api/src/reports/payout-tracker/payout-tracker.config.ts:
   normaliseTrackerEmail / isValidTrackerEmail) — the API re-validates every save and is the authority.
──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

// ── The address rule (mirror of the API) ──────────────────────────────────────────────────────────────────────

const EMAIL_SHAPE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_EMAIL_CHARS = /[,;<>"():\x00-\x1f\x7f]/;
const ZERO_WIDTH_RE = /[\u00AD\u180E\u200B-\u200F\u2060-\u2064\uFEFF]/g;

/** Strip zero-width characters, trim, lower-case. */
export const normaliseEmail = (s: string) => s.replace(ZERO_WIDTH_RE, '').trim().toLowerCase();

/** Valid after normalising: the basic shape; none of , ; < > " ( ) : or control chars; no ".."; the local part neither
 *  starts nor ends with a dot. */
export function isValidTrackerEmail(s: string): boolean {
  const e = normaliseEmail(s);
  if (!EMAIL_SHAPE_RE.test(e) || FORBIDDEN_EMAIL_CHARS.test(e) || e.includes('..')) return false;
  const local = e.slice(0, e.indexOf('@'));
  return !local.startsWith('.') && !local.endsWith('.');
}

// ── Paste extraction ──────────────────────────────────────────────────────────────────────────────────────────

export interface ExtractResult {
  /** Valid addresses, normalised, first-occurrence order, deduped. */
  addresses: string[];
  /** Things that look like an address but are not valid (shown verbatim, never dropped silently). */
  invalid: string[];
  /** Addresses that appeared more than once in the paste (each listed once). */
  repeated: string[];
  /** Words that were not attached to any address (most likely a name with no email). Not added; listed separately. */
  ignoredNames: string[];
}

/** Brackets / quotes around a token, plus trailing sentence punctuation ("(a@b.com)." → "a@b.com"). */
const EDGE_RE = /^[\s'"`()[\]{}<>]+|[\s'"`()[\]{}<>.,:;]+$/g;
/** Strip brackets, then a mailto: prefix, then brackets again ("[mailto:a@b.com]" → "a@b.com"). */
const cleanToken = (t: string) => t.replace(EDGE_RE, '').replace(/^mailto:/i, '').replace(EDGE_RE, '');

/** Something before an "@" — an attempted address (valid or not, e.g. "rahul@"). A lone "@" or "@Bajaj" is a name word. */
const looksLikeAddress = (w: string) => /[^\s@]@/.test(w);
/** A host name with a common TLD and no "@" (e.g. "rahul.x.com" — an address missing its "@"). */
const DOMAIN_ONLY_RE = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.(com|in|org|net|co|io|biz|info|gov|edu|ac|ae|uk|us|me|app|dev|ai)$/i;

/**
 * Extract every address from free text (Outlook "Name <a@b.c>; …", comma / semicolon / newline / tab lists, Excel
 * rows, "Name (a@b.c)", "a@b.c (Name)", mailto: links).
 *
 * Words with no address shape are held as a possible DISPLAY NAME:
 *   · an <angle> / (paren) / [bracket] address consumes every held word since the last ";" or address — so an Outlook
 *     name may contain a comma or wrap across lines ("Isha\nArora <…>");
 *   · a BARE address consumes the held words since the last comma ("Rahul Jain<TAB>rahul@x.com");
 *   · words after an address on the same entry are its name ("rahul@x.com (Rahul Jain)").
 * Held words that never meet an address are returned in `ignoredNames` — never as invalid, never dropped silently. In
 * a list with no ";" at all, a line break ends an entry (one per line); in an Outlook list (";" present) it does not.
 * An address-looking token that is not valid (bad address, or a host name with no "@") is `invalid`.
 */
export function extractAddresses(rawText: string): ExtractResult {
  const text = rawText.replace(ZERO_WIDTH_RE, '');
  const outlookStyle = text.includes(';');
  const addresses: string[] = [];
  const invalid: string[] = [];
  const repeated: string[] = [];
  const ignoredNames: string[] = [];

  let segments: string[][] = [[]]; // held name words, split at commas
  let entryHasAddress = false;
  let lastBare: string | null = null; // the bare address immediately before (for "x@y <x@y>" / "x@y<mailto:x@y>")

  const pushUnique = (list: string[], v: string) => { if (v && !list.includes(v)) list.push(v); };
  const heldText = (segs: string[][]) => segs.map((s) => s.join(' ')).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const flushAsNames = (segs: string[][]) => { for (const s of segs) pushUnique(ignoredNames, s.join(' ').replace(/\s+/g, ' ').trim()); };
  const endEntry = () => {
    if (!entryHasAddress) flushAsNames(segments);
    segments = [[]];
    entryHasAddress = false;
    lastBare = null;
  };
  const addValid = (email: string) => {
    if (addresses.includes(email)) pushUnique(repeated, email);
    else addresses.push(email);
  };
  /** An address inside <…>, (…) or […]. */
  const bracketed = (inner: string) => {
    const name = heldText(segments);
    segments = [[]];
    const norm = normaliseEmail(inner);
    if (isValidTrackerEmail(inner)) {
      if (lastBare !== norm) addValid(norm); // "x@y <x@y>": the bare one was its display name — not a repeat
    } else {
      pushUnique(invalid, name ? `${name} <${inner}>` : `<${inner}>`);
    }
    entryHasAddress = true;
    lastBare = null;
  };

  // An unterminated quote / bracket ends at a line break, ";" or "<" (so it can never swallow the next address).
  const TOKEN_RE = /"[^"\r\n;<]*"?|<[^>\r\n;]*>?|\([^)\r\n;<]*\)?|\[[^\]\r\n;<]*\]?|;|,|\r\n|\r|\n|[ \t\f\v]+|[^\s;,<>"()[\]]+|./g;
  for (const m of text.matchAll(TOKEN_RE)) {
    const tok = m[0];
    if (/^[ \t\f\v]+$/.test(tok)) continue;
    if (tok === ';') { endEntry(); continue; }
    if (tok === '\n' || tok === '\r' || tok === '\r\n') {
      if (entryHasAddress) { segments = [[]]; entryHasAddress = false; lastBare = null; }
      else if (!outlookStyle) endEntry();
      // Outlook list with no address yet on this entry: the line break is just a wrapped display name.
      continue;
    }
    if (tok === ',') {
      if (entryHasAddress) { segments = [[]]; entryHasAddress = false; }
      else segments.push([]);
      lastBare = null;
      continue;
    }
    const first = tok[0];
    if (first === '"') { // quoted display name
      const q = tok.replace(/"/g, '').trim();
      if (q) segments[segments.length - 1].push(q);
      lastBare = null;
      continue;
    }
    if (first === '<' || first === '(' || first === '[') {
      const inner = cleanToken(tok);
      // <…> holding any "@" is an address attempt; (…) / […] only when it looks like one ("(Rahul @ Bajaj)" is a name).
      if (first === '<' ? inner.includes('@') : looksLikeAddress(inner)) bracketed(inner);
      else {
        // "(Rahul Jain)" / "<Rahul>" — name words.
        const words = tok.replace(/^[<([]|[>)\]]$/g, '').trim();
        if (words) segments[segments.length - 1].push(words);
        lastBare = null;
      }
      continue;
    }
    const word = cleanToken(tok);
    if (!word) continue;
    if (looksLikeAddress(word)) {
      // The words since the last comma are this address's name; anything held before a comma had no address.
      flushAsNames(segments.slice(0, -1).filter(() => !entryHasAddress));
      segments = [[]];
      if (isValidTrackerEmail(word)) { const n = normaliseEmail(word); addValid(n); lastBare = n; }
      else { pushUnique(invalid, word); lastBare = null; }
      entryHasAddress = true;
      continue;
    }
    lastBare = null;
    if (DOMAIN_ONLY_RE.test(word)) { pushUnique(invalid, word); continue; }
    segments[segments.length - 1].push(word);
  }
  endEntry();
  return { addresses, invalid, repeated, ignoredNames };
}

// ── Plans (add / remove a paste) ──────────────────────────────────────────────────────────────────────────────

export type ListName = 'to' | 'cc';
export const LIST_LABEL: Record<ListName, string> = { to: 'To', cc: 'CC' };
const other = (l: ListName): ListName => (l === 'to' ? 'cc' : 'to');

export interface PasteNotes {
  invalid: string[];
  repeated: string[];
  ignoredNames: string[];
}

export interface AddPlan extends PasteNotes {
  kind: 'add';
  /** Addresses that will be added to the target list. */
  toAdd: string[];
  /** Already on the target list — skipped. */
  alreadyPresent: string[];
  /** Adding to To an address that is in CC moves it (removed from CC). */
  movedFromCc: string[];
  /** Adding to CC an address that is already in To — skipped (an address is in one list only). */
  alreadyInTo: string[];
}

export function planAdd(text: string, target: ListName, to: string[], cc: string[]): AddPlan {
  const { addresses, invalid, repeated, ignoredNames } = extractAddresses(text);
  const own = new Set(target === 'to' ? to : cc);
  const plan: AddPlan = { kind: 'add', toAdd: [], alreadyPresent: [], movedFromCc: [], alreadyInTo: [], invalid, repeated, ignoredNames };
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

export function applyAdd(plan: AddPlan, target: ListName, to: string[], cc: string[]): { to: string[]; cc: string[] } {
  if (target === 'to') {
    const moved = new Set(plan.movedFromCc);
    return { to: [...to, ...plan.toAdd], cc: cc.filter((a) => !moved.has(a)) };
  }
  return { to, cc: [...cc, ...plan.toAdd] };
}

export interface RemovePlan extends PasteNotes {
  kind: 'remove';
  /** On the target list — will be removed. */
  toRemove: string[];
  /** Valid addresses that are not on the target list (nothing to remove). */
  notOnList: string[];
  /** …of those, the ones that ARE on the other list (said so, so nobody wonders where they went). */
  onOtherList: string[];
}

export function planRemove(text: string, target: ListName, to: string[], cc: string[]): RemovePlan {
  const { addresses, invalid, repeated, ignoredNames } = extractAddresses(text);
  const own = new Set(target === 'to' ? to : cc);
  const otherList = new Set(target === 'to' ? cc : to);
  const plan: RemovePlan = { kind: 'remove', toRemove: [], notOnList: [], onOtherList: [], invalid, repeated, ignoredNames };
  for (const a of addresses) {
    if (own.has(a)) plan.toRemove.push(a);
    else {
      plan.notOnList.push(a);
      if (otherList.has(a)) plan.onOtherList.push(a);
    }
  }
  return plan;
}

export function applyRemove(plan: RemovePlan, target: ListName, to: string[], cc: string[]): { to: string[]; cc: string[] } {
  const gone = new Set(plan.toRemove);
  return target === 'to' ? { to: to.filter((a) => !gone.has(a)), cc } : { to, cc: cc.filter((a) => !gone.has(a)) };
}

// ── Review (always from the CURRENT draft vs the saved lists) ───────────────────────────────────────────────────

const minus = (a: string[], b: string[]) => {
  const s = new Set(b);
  return a.filter((x) => !s.has(x));
};
const uniq = (a: string[]) => [...new Set(a)];

export interface Lists { to: string[]; cc: string[] }

export interface Review {
  added: Lists;
  removed: Lists;
  /** Was in CC, now in To / was in To, now in CC — shown as moves, not as an add + a remove. */
  movedToTo: string[];
  movedToCc: string[];
  /** Any real change (an order-only difference is NOT a change). */
  changed: boolean;
}

export function buildReview(saved: Lists, draft: Lists): Review {
  const movedToTo = draft.to.filter((a) => saved.cc.includes(a) && !saved.to.includes(a));
  const movedToCc = draft.cc.filter((a) => saved.to.includes(a) && !saved.cc.includes(a));
  const added = { to: minus(minus(draft.to, saved.to), movedToTo), cc: minus(minus(draft.cc, saved.cc), movedToCc) };
  const removed = { to: minus(minus(saved.to, draft.to), movedToCc), cc: minus(minus(saved.cc, draft.cc), movedToTo) };
  const changed = [added.to, added.cc, removed.to, removed.cc, movedToTo, movedToCc].some((l) => l.length > 0);
  return { added, removed, movedToTo, movedToCc, changed };
}

/** After a 409: re-apply MY changes (vs what I loaded) on top of the fresh lists. CC never repeats a To address. */
export function reapplyChanges(loaded: Lists, draft: Lists, fresh: Lists): Lists {
  const r = buildReview(loaded, draft);
  const to = uniq([...minus(fresh.to, [...r.removed.to, ...r.movedToCc]), ...r.added.to, ...r.movedToTo]);
  const cc = minus(uniq([...minus(fresh.cc, [...r.removed.cc, ...r.movedToTo]), ...r.added.cc, ...r.movedToCc]), to);
  return { to, cc };
}

// ── Header / formatting ─────────────────────────────────────────────────────────────────────────────────────────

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
  /** Plain-English problems with the saved setting ([] when fine). */
  problems?: string[];
  updatedAt: string | null;
  /** Concurrency token — sent back on save as expectedVersion. */
  version: string | null;
  canEdit: boolean;
  maxTotalRecipients: number;
  lastChange: { byName: string; at: string } | null;
}

export interface TrackerSaveResult extends TrackerView {
  changed: boolean;
  added: Lists;
  removed: Lists;
  duplicatesRemoved: string[];
  ccAlsoInTo: string[];
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** "On · 10:00 IST · Mon–Sat · 378 recipients" | "Off · …" | "Not set up for this client". */
export function trackerSummary(v: Pick<TrackerView, 'configured' | 'enabled' | 'sendTimeIst' | 'days' | 'recipients' | 'cc'>): string {
  if (!v.configured) return 'Not set up for this client';
  const total = new Set([...v.recipients, ...v.cc]).size;
  return [v.enabled ? 'On' : 'Off', `${v.sendTimeIst} IST`, formatDays(v.days), plural(total, 'recipient')].join(' · ');
}

export { other as otherList };
