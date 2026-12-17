/**
 * Scratch cards — "Outlet beats + ISR mapping" (owner 2026-12-07, Pladis; TENANT-SCOPED behind ONE per-client switch,
 * Gifsy-only, default OFF — when off nothing here is consulted and every flow is exactly as before).
 *
 * PURE rules + the blank-ID outlet conventions (no DB except the switch reader):
 *  - Redemption restriction (`mayRedeemOutlet`): an outlet MAPPED to an ISR may be redeemed only by that ISR or someone
 *    ABOVE them in the reporting chain ⇔ the mapped ISR is in the caller's downline (self included). An UNMAPPED outlet:
 *    anyone in the sales team. The downline is built with `descendantSalesUserIds(..., { includeDeleted: true })` so a
 *    mapped ISR who was REMOVED stays redeemable by the managers above them (the outlet is not orphaned); a removed ISR
 *    can never redeem themselves (their own login is refused upstream).
 *  - Blank-ID outlets: a rep may add a NEW outlet with only a name + beat name and NO outlet ID. It is stored with
 *    outletCode = '' and a synthetic outletCodeKey `~NO-ID~<36 hex>` (43 chars > OUTLET_ID_MAX_CHARS, so no upload row
 *    or typed lookup can ever produce / match it — it keeps @@unique(campaignId, outletCodeKey) and the NOT NULL
 *    column without a schema change that would ripple through every consumer). Identity = ScratchOutlet.id; cumulative
 *    cases / club / bound mobile live on that row exactly as for any other outlet. Head office gives it the real ID
 *    later through the outlet-list upload's "New outlet ref" column (= this id).
 */
import { createHash, randomBytes } from 'node:crypto';
import { scratchFlagsOf } from '../campaign-live';

/** The plain refusal (owner wording) when the caller may not redeem a mapped outlet. */
export const OUTLET_MAPPED_TO_ANOTHER_ISR_MESSAGE = 'This outlet is mapped to another ISR — only they or their managers can give it cards.';

/** Where a blank-ID outlet's ID is shown (reports, transactions, Excel, outlet list). */
export const NO_OUTLET_ID_LABEL = '— (new, no ID yet)';

export const NO_ID_KEY_PREFIX = '~NO-ID~';

/** A fresh synthetic key for a blank-ID outlet (never equal to upper(trim(any real outlet ID ≤ 40 chars))). */
export function newBlankIdOutletKey(): string {
  return `${NO_ID_KEY_PREFIX}${randomBytes(18).toString('hex')}`;
}

/** True for a rep-added outlet that has no outlet ID yet. */
export function isBlankIdOutlet(o: { outletCode: string | null | undefined }): boolean {
  return !o.outletCode;
}

/** The outlet ID for display: the code, or "— (new, no ID yet)". */
export function outletIdDisplay(outletCode: string | null | undefined): string {
  return outletCode ? outletCode : NO_OUTLET_ID_LABEL;
}

/**
 * May `caller` redeem (give cards to) `outlet`? PURE.
 * @param downlineIds the caller's own SalesUser id + every SalesUser below them (removed ones included — see header).
 */
export function mayRedeemOutlet(
  caller: { salesUserId: string; wholeTenant?: boolean },
  outlet: { mappedSalesUserId: string | null | undefined },
  downlineIds: ReadonlySet<string>,
): boolean {
  if (!outlet.mappedSalesUserId) return true;
  if (!caller.salesUserId) return false;
  // Head of sales (or anyone above the whole team) may redeem every mapped outlet — orphaned subtrees included
  // (an ISR whose chain no longer reaches the top is still "below" head of sales). Audit 2026-12-08.
  if (caller.wholeTenant) return true;
  if (outlet.mappedSalesUserId === caller.salesUserId) return true;
  return downlineIds.has(outlet.mappedSalesUserId);
}

/** The per-client switch: `clients.features.scratchOutletMapping`, a Gifsy-only console scratch sub-switch. */
export const OUTLET_MAPPING_FEATURE_KEY = 'scratchOutletMapping';

/**
 * Is "Outlet beats + ISR mapping" on for this client? Fails CLOSED (anything but an exact `true` = off), and only while
 * the scratch module itself is on. Set by Gifsy in the console (client → Scratch cards module → sub-switches; the
 * console PATCH stores only real booleans for it and audits every change).
 */
export function outletMappingEnabledFrom(features: unknown): boolean {
  if (!scratchFlagsOf(features).scratchCards) return false;
  const f = features && typeof features === 'object' && !Array.isArray(features) ? (features as Record<string, unknown>) : {};
  return f[OUTLET_MAPPING_FEATURE_KEY] === true;
}

/** Reads the client's features (uncached — switching it off is immediate) and applies `outletMappingEnabledFrom`. */
export async function outletMappingEnabled(
  db: { client: { findUnique: (args: { where: { id: string }; select: { features: true } }) => Promise<{ features: unknown } | null> } },
  clientId: string,
): Promise<boolean> {
  try {
    const row = await db.client.findUnique({ where: { id: clientId }, select: { features: true } });
    return outletMappingEnabledFrom(row?.features);
  } catch {
    return false;
  }
}

/** Upload "ISR ID" cell value that REMOVES the mapping (blank keeps the current one). */
export const ISR_CLEAR_TOKEN = 'NONE';

/** Max chars of a beat ID / beat name (upload and rep-typed). */
export const BEAT_MAX_CHARS = 100;

// ── Phase 2: new outlets added at redemption + 194R reference ──────────────────────────────────────────────────────

/** Rep-typed beat name: spaces collapsed, required, ≤ BEAT_MAX_CHARS, plain characters only, no web address. */
export function checkBeatName(raw: unknown): { beatName: string } | { error: string } {
  const v = (typeof raw === 'string' ? raw : '').trim().replace(/\s+/g, ' ');
  if (!v) return { error: 'Enter the beat name.' };
  if (v.length > BEAT_MAX_CHARS) return { error: `The beat name is longer than ${BEAT_MAX_CHARS} characters — shorten it.` };
  if (!/^[\p{L}\p{M}\p{N} .,&'\/()#-]+$/u.test(v)) return { error: "The beat name can use only letters, numbers, spaces and . , & ' - / ( ) # — remove any other symbols." };
  if (/(https?:\/\/|www\.|\.(com|in|net|org)\b)/i.test(v)) return { error: 'The beat name cannot contain a link or web address.' };
  return { beatName: v };
}

/**
 * The OTP / lock key of a NEW outlet that does not exist yet (name + beat typed by the rep). Stable across send-otp →
 * verify → quote → submit (the form re-sends the same name + beat). 45 chars > OUTLET_ID_MAX_CHARS, so it can never be a
 * typed outlet ID. The outlet itself gets its own `newBlankIdOutletKey()` when the redemption is saved.
 */
export function pendingNewOutletKey(name: string, beatName: string): string {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  return `~NEW~${createHash('sha256').update(`${norm(name)}|${norm(beatName)}`).digest('hex').slice(0, 40)}`;
}

/** Owner 2026-12-08: a rep-added outlet is mapped to its creator ONLY when the creator is an ISR; managers leave it unmapped. */
export function mappingForNewOutlet(creatorRole: string, creatorSalesUserId: string): string | null {
  return creatorRole === 'SALES_ISR' ? creatorSalesUserId : null;
}

/**
 * 194R "record now, carry over" (owner 2026-12-08): a no-ID outlet's prize is recorded in Off-portal payments under its
 * internal reference `NOID-<ScratchOutlet.id>` (so TDS is never missed); when head office gives the outlet its real ID
 * (outlet-list upload "New outlet ref"), those register rows + its payee are re-keyed to the real ID in the same
 * transaction (scratch/tds/scratch-tds-carry-over.ts).
 */
export function noIdTdsRef(outletId: string): { code: string; key: string } {
  const code = `NOID-${outletId}`;
  return { code, key: code.trim().toUpperCase() };
}

/**
 * Audit 2026-12-08: the caller is "above the whole team" — role SALES_HO, or their downline already holds every live
 * sales user of the tenant. Such a caller may redeem (and search) every mapped outlet, orphaned subtrees included.
 */
export function coversWholeTenant(
  role: string,
  downline: ReadonlySet<string>,
  edges: ReadonlyArray<{ id: string; deletedAt?: Date | null }>,
): boolean {
  if (role === 'SALES_HO') return true;
  return edges.length > 0 && edges.every((e) => e.deletedAt != null || downline.has(e.id));
}

/**
 * THE canonical key of an outlet name / beat name (audit 2026-12-08) — one rule in JS, stored on the row
 * (scratch_outlets.nameKey / beatKey) and compared as-is: Unicode NFKC, punctuation and symbols → space, every Unicode
 * space (tab, NBSP U+00A0, …) collapsed to one space, trimmed, lower-cased. "Sharma Stores." = "Sharma-Stores" =
 * "sharma<NBSP>stores" = "<TAB>Sharma Stores". Null for a blank value.
 */
export function outletTextKey(s: string | null | undefined): string | null {
  const k = (s ?? '')
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/[\s\p{Z}]+/gu, ' ')
    .trim()
    .toLowerCase();
  return k || null;
}

/** Kept for callers that want a plain string ('' for blank). */
export const normOutletText = (s: string | null | undefined): string => outletTextKey(s) ?? '';

/** Prefix of an exact-text name key — never produced by `outletTextKey` ("~" is a symbol, always stripped there). */
export const EXACT_NAME_KEY_PREFIX = '~exact~';
/** Every character the strict (default) outlet-name rule allows: letters, marks, digits, spaces and . , & ' - / */
const STRICT_NAME_CHARS_ONLY = /^[\p{L}\p{M}\p{N}\s.,&'\-/]*$/u;

/**
 * THE key of an OUTLET NAME (beats keep `outletTextKey`). Owner 2026-12-16 ("match on the exact text"): the normal
 * canonical key, ignoring invisible formatting characters (Unicode Cf — ZWJ / ZWNJ / zero-width, kept in a free name);
 * and when that is empty for a name of only symbols / emoji (e.g. "🛒", "★★", "@@@") — possible only with the client's
 * "Outlet name is free text" switch — an EXACT-TEXT key: NFKC, lower-cased, whitespace / Cf / variation selectors
 * removed, prefixed `~exact~`, so a second "🛒" in the same beat is the same shop. Limited to free names by CONTENT: a
 * name the strict rule allows (letters / digits / spaces and . , & ' - /) gets exactly the key it got before (null for
 * punctuation only), so no strict client's stored or computed key changes.
 */
export function outletNameKey(s: string | null | undefined): string | null {
  const v = (s ?? '').replace(/\p{Cf}/gu, '');
  // A strict-rule name: exactly the key it always had.
  if (STRICT_NAME_CHARS_ONLY.test(v)) return outletTextKey(v);
  // A free name: the normal key (variation selectors ignored, so "❤️" = "❤") when it holds a letter or digit; otherwise
  // (only symbols / emoji) the exact text.
  const k = outletTextKey(v.replace(/[\uFE00-\uFE0F]/gu, ''));
  if (k && /[\p{L}\p{N}]/u.test(k)) return k;
  const exact = v.normalize('NFKC').toLowerCase().replace(/[\s\p{Z}\p{Cf}\uFE00-\uFE0F]+/gu, '');
  return exact ? `${EXACT_NAME_KEY_PREFIX}${exact}` : null;
}

/** The stored keys of a name / beat write — spread into every create / update that sets name or beatName. */
export function outletKeysFor(d: { name?: string | null; beatName?: string | null }): { nameKey?: string | null; beatKey?: string | null } {
  return {
    ...('name' in d ? { nameKey: outletNameKey(d.name) } : {}),
    ...('beatName' in d ? { beatKey: outletTextKey(d.beatName) } : {}),
  };
}

/** Refusal when a rep adds a NEW outlet that is already in the list (same name + beat). */
export const OUTLET_ALREADY_IN_LIST_MESSAGE = 'This outlet is already in the list — pick it from the search.';
/** Refusal when the switch is ON and a typed outlet ID is not in the list. */
export const PICK_FROM_SEARCH_MESSAGE = 'Pick the outlet from the search, or add it as a new outlet.';
/** Refusal when a picked outlet changed (got its ID, or was removed) while the rep was working. */
export const OUTLET_CHANGED_MESSAGE = 'The outlet changed — search again.';

// ── Possible duplicate outlets (head office, non-blocking — audit 2026-12-08) ──────────────────────────────────────

export interface DuplicateCandidate {
  id: string;
  outletCode: string;
  name: string | null;
  beatName: string | null;
}
export interface DuplicatePair {
  beat: string;
  a: DuplicateCandidate;
  b: DuplicateCandidate;
  why: 'SAME_NAME' | 'SIMILAR_NAME' | 'NAME_INSIDE_OTHER' | 'SAME_NAME_OTHER_BEAT';
}
/** Outlets compared pairwise per beat at most (a bigger beat is listed as "not checked" — never silently skipped). */
export const DUPLICATE_BEAT_MAX = 500;
export const DUPLICATE_PAIRS_MAX = 300;

const tokensOfKey = (key: string): Set<string> => new Set(key.split(' ').filter((t) => t.length > 1));

/** PURE: name similarity of two canonical keys — same, ≥ 60 % shared words (2+ words each), or one inside the other. */
function keyMatch(a: string, b: string, ta: Set<string>, tb: Set<string>): Exclude<DuplicatePair['why'], 'SAME_NAME_OTHER_BEAT'> | null {
  if (a === b) return 'SAME_NAME';
  if (ta.size >= 2 && tb.size >= 2) {
    let shared = 0;
    for (const t of ta) if (tb.has(t)) shared++;
    if (shared / (ta.size + tb.size - shared) >= 0.6) return 'SIMILAR_NAME';
  }
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 5 && long.includes(short)) return 'NAME_INSIDE_OTHER';
  return null;
}

/** PURE: name similarity of two raw names (canonical keys). */
export function nameMatch(x: string, y: string): Exclude<DuplicatePair['why'], 'SAME_NAME_OTHER_BEAT'> | null {
  const a = outletNameKey(x);
  const b = outletNameKey(y);
  if (!a || !b) return null;
  return keyMatch(a, b, tokensOfKey(a), tokensOfKey(b));
}

/**
 * PURE: possible duplicates. (1) Within the SAME beat (canonical beat key): same / similar / contained names — pairwise,
 * a beat of more than DUPLICATE_BEAT_MAX outlets is listed as not checked. (2) Across ALL beats (and outlets with no
 * beat): the SAME canonical name — a shop added again under another (or no) beat. Keys / tokens are computed once.
 * At most DUPLICATE_PAIRS_MAX pairs (truncated is said). Outlets with no beat are counted, never silently skipped.
 */
export function possibleDuplicates(outlets: DuplicateCandidate[]): {
  pairs: DuplicatePair[];
  truncated: boolean;
  beatsNotChecked: Array<{ beat: string; outlets: number }>;
  outletsWithoutBeat: number;
  beatMax: number;
} {
  const prepared = outlets
    .map((o) => ({ o, nk: outletNameKey(o.name), bk: outletTextKey(o.beatName) }))
    .filter((x): x is { o: DuplicateCandidate; nk: string; bk: string | null } => !!x.nk)
    .map((x) => ({ ...x, tokens: tokensOfKey(x.nk) }));
  const outletsWithoutBeat = prepared.filter((x) => !x.bk).length;
  const pairs: DuplicatePair[] = [];
  const seen = new Set<string>();
  const beatsNotChecked: Array<{ beat: string; outlets: number }> = [];
  let truncated = false;
  const add = (a: DuplicateCandidate, b: DuplicateCandidate, why: DuplicatePair['why'], beat: string): boolean => {
    const k = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
    if (seen.has(k)) return true;
    if (pairs.length >= DUPLICATE_PAIRS_MAX) {
      truncated = true;
      return false;
    }
    seen.add(k);
    pairs.push({ beat, a, b, why });
    return true;
  };
  const byBeat = new Map<string, typeof prepared>();
  for (const x of prepared) if (x.bk) byBeat.set(x.bk, [...(byBeat.get(x.bk) ?? []), x]);
  scan: for (const group of byBeat.values()) {
    if (group.length > DUPLICATE_BEAT_MAX) {
      beatsNotChecked.push({ beat: group[0].o.beatName ?? group[0].bk ?? '', outlets: group.length });
      continue;
    }
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const why = keyMatch(group[i].nk, group[j].nk, group[i].tokens, group[j].tokens);
        if (why && !add(group[i].o, group[j].o, why, group[i].o.beatName ?? '')) break scan;
      }
    }
  }
  if (!truncated) {
    const byName = new Map<string, typeof prepared>();
    for (const x of prepared) byName.set(x.nk, [...(byName.get(x.nk) ?? []), x]);
    names: for (const group of byName.values()) {
      if (group.length < 2) continue;
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          if (group[i].bk && group[i].bk === group[j].bk) continue; // already compared within the beat
          const beat = [group[i].o.beatName || 'no beat', group[j].o.beatName || 'no beat'].join(' / ');
          if (!add(group[i].o, group[j].o, 'SAME_NAME_OTHER_BEAT', beat)) break names;
        }
      }
    }
  }
  return { pairs, truncated, beatsNotChecked, outletsWithoutBeat, beatMax: DUPLICATE_BEAT_MAX };
}
