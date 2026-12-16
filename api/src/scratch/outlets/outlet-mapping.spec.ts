/**
 * "Outlet beats + ISR mapping" (owner 2026-12-07, Pladis) — the PURE redemption rule + blank-ID conventions + the
 * fail-closed switch reader.
 */
import { descendantSalesUserIds } from '../../sales/sales-hierarchy-access.helper';
import {
  outletKeysFor,
  outletTextKey,
  coversWholeTenant,
  nameMatch,
  normOutletText,
  OUTLET_ALREADY_IN_LIST_MESSAGE,
  OUTLET_CHANGED_MESSAGE,
  PICK_FROM_SEARCH_MESSAGE,
  possibleDuplicates,
  isBlankIdOutlet,
  mayRedeemOutlet,
  NO_ID_KEY_PREFIX,
  NO_OUTLET_ID_LABEL,
  newBlankIdOutletKey,
  outletIdDisplay,
  outletMappingEnabled,
  outletMappingEnabledFrom,
  pendingNewOutletKey,
  outletNameKey,
} from './outlet-mapping';
import { OUTLET_ID_MAX_CHARS, outletCodeKeyOf } from './scratch-outlets.parse';
import { checkOutletName } from '../redeem/redeem.rules';

// HO ← ASM ← SO1 ← ISR1, ISR2 ;  SO2 (removed) ← ISR3 ;  SO3 ← ISR4
const edges = [
  { id: 'HO', reportingToId: null },
  { id: 'ASM', reportingToId: 'HO' },
  { id: 'SO1', reportingToId: 'ASM' },
  { id: 'ISR1', reportingToId: 'SO1' },
  { id: 'ISR2', reportingToId: 'SO1' },
  { id: 'SO2', reportingToId: 'ASM', deletedAt: new Date() },
  { id: 'ISR3', reportingToId: 'SO2' },
  { id: 'SO3', reportingToId: 'HO' },
  { id: 'ISR4', reportingToId: 'SO3' },
  { id: 'ISR5', reportingToId: 'SO3', deletedAt: new Date() },
];
const down = (id: string) => descendantSalesUserIds(id, edges, { includeDeleted: true });
const may = (caller: string, mapped: string | null) => mayRedeemOutlet({ salesUserId: caller }, { mappedSalesUserId: mapped }, down(caller));

describe('mayRedeemOutlet', () => {
  it('unmapped outlet: anyone in the sales team', () => {
    for (const c of ['HO', 'ASM', 'SO1', 'ISR1', 'ISR4']) expect(may(c, null)).toBe(true);
  });

  it('mapped outlet: the mapped ISR and every manager above them', () => {
    for (const c of ['ISR1', 'SO1', 'ASM', 'HO']) expect(may(c, 'ISR1')).toBe(true);
  });

  it('mapped outlet: a peer ISR, another branch, or someone BELOW is refused', () => {
    expect(may('ISR2', 'ISR1')).toBe(false); // peer
    expect(may('SO3', 'ISR1')).toBe(false); // other branch
    expect(may('ISR4', 'ISR1')).toBe(false);
    expect(may('ISR1', 'SO1')).toBe(false); // mapped above the caller (data oddity) — only SO1 and above
  });

  it("a REMOVED manager in the chain is walked through — the ASM still reaches the removed SO's ISR", () => {
    expect(may('ASM', 'ISR3')).toBe(true);
    expect(may('HO', 'ISR3')).toBe(true);
  });

  it('an outlet mapped to a REMOVED ISR stays with the managers above them (not orphaned)', () => {
    expect(may('SO3', 'ISR5')).toBe(true);
    expect(may('HO', 'ISR5')).toBe(true);
    expect(may('ISR4', 'ISR5')).toBe(false);
  });

  it('a mapping to someone not in the tenant edge list is refused for everyone but an exact id match', () => {
    expect(may('HO', 'ghost')).toBe(false);
    expect(mayRedeemOutlet({ salesUserId: '' }, { mappedSalesUserId: 'ISR1' }, new Set())).toBe(false);
  });
});

describe('blank-ID outlet conventions', () => {
  it('synthetic key is longer than any real outlet ID, so no upload row / typed lookup can ever produce it', () => {
    const k = newBlankIdOutletKey();
    expect(k.startsWith(NO_ID_KEY_PREFIX)).toBe(true);
    expect(k.length).toBeGreaterThan(OUTLET_ID_MAX_CHARS);
    expect(newBlankIdOutletKey()).not.toBe(k);
    // Even a 40-char typed ID that starts with the prefix maps to a different key.
    const typed = `${NO_ID_KEY_PREFIX}${'a'.repeat(OUTLET_ID_MAX_CHARS - NO_ID_KEY_PREFIX.length)}`;
    expect(outletCodeKeyOf(typed)).not.toBe(k);
  });

  it('display: the code, or "— (new, no ID yet)"', () => {
    expect(isBlankIdOutlet({ outletCode: '' })).toBe(true);
    expect(isBlankIdOutlet({ outletCode: 'A1' })).toBe(false);
    expect(outletIdDisplay('')).toBe(NO_OUTLET_ID_LABEL);
    expect(outletIdDisplay(null)).toBe(NO_OUTLET_ID_LABEL);
    expect(outletIdDisplay('A1')).toBe('A1');
  });
});

describe('outletMappingEnabled (phase-1 stub — fails closed)', () => {
  it('only an exact true, and only with scratch cards on', () => {
    expect(outletMappingEnabledFrom({ scratchCards: true, scratchOutletMapping: true })).toBe(true);
    expect(outletMappingEnabledFrom({ scratchCards: true, scratchOutletMapping: 'true' })).toBe(false);
    expect(outletMappingEnabledFrom({ scratchCards: false, scratchOutletMapping: true })).toBe(false);
    expect(outletMappingEnabledFrom({ scratchCards: true })).toBe(false);
    expect(outletMappingEnabledFrom(null)).toBe(false);
    expect(outletMappingEnabledFrom([])).toBe(false);
  });

  it('reads the client row by id; a read error or missing client = off', async () => {
    const findUnique = jest.fn(async () => ({ features: { scratchCards: true, scratchOutletMapping: true } }));
    await expect(outletMappingEnabled({ client: { findUnique } }, 'pladis')).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'pladis' }, select: { features: true } });
    await expect(outletMappingEnabled({ client: { findUnique: jest.fn(async () => null) } }, 'x')).resolves.toBe(false);
    await expect(outletMappingEnabled({ client: { findUnique: jest.fn(async () => Promise.reject(new Error('db'))) } }, 'x')).resolves.toBe(false);
  });
});

describe('audit fixes 2026-12-08', () => {
  it('coversWholeTenant: SALES_HO always; anyone whose downline holds every live user; otherwise no', () => {
    const e = [{ id: 'a' }, { id: 'b' }, { id: 'gone', deletedAt: new Date() }];
    expect(coversWholeTenant('SALES_HO', new Set(), e)).toBe(true);
    expect(coversWholeTenant('SALES_ASM', new Set(['a', 'b']), e)).toBe(true);
    expect(coversWholeTenant('SALES_ASM', new Set(['a']), e)).toBe(false);
    expect(mayRedeemOutlet({ salesUserId: 'ho', wholeTenant: true }, { mappedSalesUserId: 'orphan' }, new Set())).toBe(true);
  });

  it('nameMatch / possibleDuplicates: same beat only, case / space-insensitive; capped beats said', () => {
    expect(nameMatch('Sharma  Stores', 'sharma stores')).toBe('SAME_NAME');
    expect(nameMatch('Sharma General Kirana', 'General Kirana Sharma Bros')).toBe('SIMILAR_NAME');
    expect(nameMatch('Ravi Kirana', 'New Ravi Kirana Store')).toBe('NAME_INSIDE_OTHER');
    expect(nameMatch('Ravi', 'Sharma')).toBeNull();
    const out = possibleDuplicates([
      { id: '1', outletCode: 'A', name: 'Ravi Kirana', beatName: 'Mon' },
      { id: '2', outletCode: '', name: 'ravi kirana', beatName: ' MON' },
      { id: '3', outletCode: 'C', name: 'Ravi Kirana', beatName: 'Tue' },
      { id: '4', outletCode: 'D', name: null, beatName: 'Mon' },
    ]);
    expect(out.pairs.map((p) => [p.a.id, p.b.id, p.why])).toEqual([
      ['1', '2', 'SAME_NAME'],
      ['1', '3', 'SAME_NAME_OTHER_BEAT'],
      ['2', '3', 'SAME_NAME_OTHER_BEAT'],
    ]);
    expect(out.truncated).toBe(false);
    expect(out.outletsWithoutBeat).toBe(0);
  });

  it('normOutletText collapses spaces and case; the refusal texts are the owner wording', () => {
    expect(normOutletText('  Ravi   KIRANA ')).toBe('ravi kirana');
    expect(OUTLET_ALREADY_IN_LIST_MESSAGE).toBe('This outlet is already in the list — pick it from the search.');
    expect(PICK_FROM_SEARCH_MESSAGE).toBe('Pick the outlet from the search, or add it as a new outlet.');
    expect(OUTLET_CHANGED_MESSAGE).toBe('The outlet changed — search again.');
  });
});

describe('canonical name keys (audit 2026-12-08)', () => {
  it('"Sharma Stores." = "Sharma-Stores" = NBSP = leading tab = any case', () => {
    for (const x of ['Sharma Stores.', 'Sharma-Stores', 'Sharma\u00a0Stores', '\tSharma Stores', 'SHARMA   STORES', 'Ｓｈａｒｍａ Stores']) expect(outletTextKey(x)).toBe('sharma stores');
    expect(outletTextKey('  ...  ')).toBeNull();
    expect(outletKeysFor({ name: 'A.B' })).toEqual({ nameKey: 'a b' });
    expect(outletKeysFor({ beatName: null })).toEqual({ beatKey: null });
  });

  it('outlets with NO beat are compared by name across beats and counted (never skipped); big beats said', () => {
    const big = Array.from({ length: 501 }, (_, i) => ({ id: `b${i}`, outletCode: `${i}`, name: `Shop ${i}`, beatName: 'Huge' }));
    const out = possibleDuplicates([...big, { id: 'n1', outletCode: '', name: 'Sharma Stores.', beatName: null }, { id: 'n2', outletCode: 'X', name: 'sharma-stores', beatName: 'Mon' }]);
    expect(out.beatsNotChecked).toEqual([{ beat: 'Huge', outlets: 501 }]);
    expect(out.outletsWithoutBeat).toBe(1);
    expect(out.pairs.map((p) => [p.a.id, p.b.id, p.why, p.beat])).toEqual([['n1', 'n2', 'SAME_NAME_OTHER_BEAT', 'no beat / Mon']]);
  });

  it('the 300-pair cap stops the scan and says so', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, outletCode: `${i}`, name: 'Same Shop', beatName: 'Mon' }));
    const out = possibleDuplicates(many); // 435 same-name pairs
    expect(out.pairs).toHaveLength(300);
    expect(out.truncated).toBe(true);
  });
});

describe('canonical name keys with FREE outlet names (owner 2026-12-16, "Outlet name is free text")', () => {
  const free = (s: string) => (checkOutletName(s, { free: true }) as { name: string }).name;

  it('any characters give a stable key (same input ⇒ same key, every time); symbols / brackets / emoji are ignored like punctuation', () => {
    const cases: Array<[string, string]> = [
      ['Sharma (Main) #2 @Gate+1', 'sharma main 2 gate 1'],
      ['[Sharma] {Main} #2 @ Gate + 1', 'sharma main 2 gate 1'],
      ['Sharma Stores 😀🛒', 'sharma stores'],
      ['शर्मा किराना', 'शर्मा किराना'], // Devanagari letters + vowel signs kept
      ['ஷர்மா ஸ்டோர்ஸ்', 'ஷர்மா ஸ்டோர்ஸ்'], // Tamil
      ['Shop 9876543210', 'shop 9876543210'],
      ['bestdeals.in', 'bestdeals in'],
    ];
    for (const [name, key] of cases) {
      expect(outletTextKey(free(name))).toBe(key);
      expect(outletTextKey(free(name))).toBe(outletTextKey(free(name)));
      expect(outletKeysFor({ name: free(name) })).toEqual({ nameKey: key });
    }
  });

  it('cleaned characters never change the key: line breaks / tabs / zero-width / bidi marks typed by mistake still match the shop', () => {
    const key = outletTextKey(free('Sharma (Main) #2'));
    for (const v of ['Sharma\n(Main)\t#2', 'Sha\u200Brma (Main) #2', '\u202ESharma (Main) #2\u202C', '  sharma  (main)  #2  ']) expect(outletTextKey(free(v))).toBe(key);
  });

  it('owner 2026-12-16 "match on the exact text": a name of only symbols / emoji gets an exact-text key — the same text is the same shop', () => {
    expect(outletNameKey(free('🛒'))).toBe('~exact~🛒');
    expect(outletNameKey(free(' 🛒 '))).toBe(outletNameKey(free('🛒')));
    expect(outletNameKey(free('★ ★'))).toBe('~exact~★★');
    expect(outletNameKey(free('@@@'))).toBe('~exact~@@@');
    expect(outletNameKey(free('\u2764\uFE0F'))).toBe(outletNameKey(free('\u2764'))); // variation selector ignored
    expect(outletNameKey(free('🛒'))).not.toBe(outletNameKey(free('🛒🛒')));
    expect(outletKeysFor({ name: free('🛒') })).toEqual({ nameKey: '~exact~🛒' });
    // Never collides with a normal key (normal keys never hold "~").
    expect(outletTextKey('~exact~ abc')).toBe('exact abc');
    // Beats keep the normal key (no exact-text fallback).
    expect(outletKeysFor({ beatName: '★' })).toEqual({ beatKey: null });
  });

  it('strict-mode keys are unchanged: every name the strict rule allows gets exactly outletTextKey (incl. null for punctuation only)', () => {
    for (const v of ['Sharma Stores', "A & B Traders, Shop No. 4/2 - O'Neil", 'शर्मा किराना', 'Shop 12345', '...', '&', ' - / ', "'", 'x'.repeat(60)]) {
      const strict = (checkOutletName(v, { free: false }) as { name: string | null }).name;
      expect(outletNameKey(strict)).toBe(outletTextKey(strict));
    }
    expect(outletNameKey('...')).toBeNull();
  });

  it('ZWJ / ZWNJ / variation selectors kept in a free name do not change its key', () => {
    expect(outletNameKey(free('क्\u200Dष Stores'))).toBe(outletNameKey('क्ष Stores'));
    expect(outletNameKey(free('Sharma \u2764\uFE0F'))).toBe('sharma');
    expect(outletNameKey(free('Sharma \u2764'))).toBe('sharma');
  });

  it('the new-outlet OTP key is stable for the same cleaned name + beat (send-OTP → verify → submit), and differs for another shop', () => {
    const k = pendingNewOutletKey(free('Sharma (Main) #2 @Gate+1'), 'Mon');
    expect(pendingNewOutletKey(free(' sharma (main)\n#2 @gate+1 '), 'mon')).toBe(k);
    expect(pendingNewOutletKey(free('Sharma (Main) #3 @Gate+1'), 'Mon')).not.toBe(k);
    expect(k).toMatch(/^~NEW~[0-9a-f]{40}$/);
  });
});
