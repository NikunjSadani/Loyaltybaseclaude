/**
 * visibility-guide.resolve.ts — PURE resolver + grid validator for the Visibility Guide.
 * No Nest / Prisma imports (unit-testable without DI; mirrors visibility-window.helper.ts).
 *
 * Design: platform/docs/plans/VISIBILITY-GUIDE-DESIGN.md §3 (resolution) + §2 (grid rules).
 *
 * DISPLAY ONLY (D1): the result is shown to the rep and the reviewer; it must never feed approval,
 * eligibility, fraud flags or report totals. Anything not configured resolves to a plain-words
 * "No guide yet …" message (D6) — never blank, never guessed.
 *
 * The caller decides whether the client has an ENABLED guide; for a client without one this helper is
 * never called and no `guide` key is emitted (Deoleo byte-identical).
 */

import type {
  GuideAlternative,
  GuideCampaignAlternative,
  GuidePosmCode,
  GuideCampaignInput,
  GuideOutletInput,
  GuidePhotoFieldInput,
  GuideProgrammeRule,
  GuideResolution,
  GuideSlot,
  GuideStateRow,
  GuideStatus,
  GuideVersionInput,
  VisibilityGuideGrid,
} from './visibility-guide.types';

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Brand / POSM codes are joined with '|' in image keys, so they are restricted to a safe charset. */
const CODE_RE = /^[A-Za-z0-9_-]+$/;

// ─────────────────────────────────────────────────────────────────────────────
// Small shared helpers
// ─────────────────────────────────────────────────────────────────────────────

/** True for a real 'YYYY-MM' month string. */
export function isGuideMonth(v: unknown): v is string {
  return typeof v === 'string' && MONTH_RE.test(v);
}

/**
 * 'YYYY-MM' shifted by n months. Lives in this PURE leaf (moved from visibility-guide.service, which re-exports it) so
 * the campaigns contract can use it without importing the guide service (that import formed the cycle
 * contract → guide.service → scope.helper → contract).
 */
export function shiftGuideMonth(month: string, n: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 + n;
  const year = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${year}-${String(mm + 1).padStart(2, '0')}`;
}

/** 'YYYY-MM' → 'Nov 2026'. */
export function formatGuideMonth(month: string): string {
  const m = MONTH_RE.exec(month);
  if (!m) return month;
  return `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}`;
}

/**
 * Matching key for states / programme names (§3): trim, case-insensitive, collapse whitespace,
 * "&" ≡ "and". "Jammu & Kashmir" and " jammu  AND kashmir " both → "jammu and kashmir".
 */
export function normalizeGuideText(v: string | null | undefined): string {
  if (typeof v !== 'string') return '';
  return v.replace(/&/g, ' and ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Key into `VisibilityGuideGrid.images`. */
export function guideImageKey(brandCode: string, posmType: string): string {
  return `${brandCode}|${posmType}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True iff `key` is a guide image key inside THIS client's guide folder:
 * `visibility-media/<clientId>/guide/<segment>[/<segment>…]` with safe segments (no '.', '..', empty,
 * backslash). Used for grid images and campaign images; a capture photo or another client's key is false.
 */
export function isGuideMediaKey(key: unknown, clientId: string): boolean {
  if (typeof key !== 'string' || !clientId) return false;
  const prefix = new RegExp(`^visibility-media/${escapeRegExp(clientId)}/guide/(.+)$`);
  const m = prefix.exec(key);
  if (!m) return false;
  return m[1].split('/').every((seg) => /^[A-Za-z0-9._-]+$/.test(seg) && seg !== '.' && seg !== '..');
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function trimmed(v: string | null | undefined): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
}

/**
 * How an outlet's programme reads in a message — never the programme twice:
 *   SAMT / Privilege → 'SAMT Privilege'; Unnati / 'Unnati Lite' → 'Unnati Lite' (the sub-programme already names the
 *   programme); TOT / TOT → 'TOT'; only one of them set → that one.
 */
export function outletProgrammeText(programName: string, subProgram: string): string {
  if (!programName || !subProgram) return subProgram || programName;
  const prog = normalizeGuideText(programName);
  const sub = normalizeGuideText(subProgram);
  if (` ${sub} `.includes(` ${prog} `)) return subProgram;
  return `${programName} ${subProgram}`;
}

function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function asRecord<T>(v: unknown): Record<string, T> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {};
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Version / row / rule selection
// ─────────────────────────────────────────────────────────────────────────────

/** The version month M uses: greatest validFromMonth <= M (D4). null when M is before every version. */
export function pickGuideVersion<V extends { validFromMonth: string }>(versions: V[], month: string): V | null {
  let best: V | null = null;
  for (const v of versions ?? []) {
    if (!isGuideMonth(v?.validFromMonth) || v.validFromMonth > month) continue;
    if (!best || v.validFromMonth > best.validFromMonth) best = v;
  }
  return best;
}

/** The single state row covering the outlet's state (a state may appear in only one row; first wins defensively). */
function findStateRow(grid: VisibilityGuideGrid, outletState: string): GuideStateRow | null {
  const key = normalizeGuideText(outletState);
  for (const row of asArray<GuideStateRow>(grid.stateRows)) {
    if (asArray<string>(row?.outletStates).some((s) => normalizeGuideText(s) === key)) return row;
  }
  return null;
}

/**
 * The programme rule for the outlet (§3): sub-programme must match; a rule with a programme-name guard
 * must also match the outlet's programme name. A guarded match beats an unguarded one (more specific).
 */
function findRule(
  grid: VisibilityGuideGrid,
  programName: string,
  subProgram: string,
): GuideProgrammeRule | null {
  const sp = normalizeGuideText(subProgram);
  const pn = normalizeGuideText(programName);
  let unguarded: GuideProgrammeRule | null = null;
  for (const rule of asArray<GuideProgrammeRule>(grid.programmeRules)) {
    if (normalizeGuideText(rule?.subProgram) !== sp) continue;
    const guard = normalizeGuideText(rule.programName);
    if (guard) {
      if (guard === pn) return rule;
    } else if (!unguarded) {
      unguarded = rule;
    }
  }
  return unguarded;
}

/** Campaigns active in `month` whose state / sub-programme filters admit the outlet (empty filter = all). */
export function activeGuideCampaigns(
  campaigns: GuideCampaignInput[],
  month: string,
  outletState: string,
  subProgram: string,
): GuideCampaignInput[] {
  const st = normalizeGuideText(outletState);
  const sp = normalizeGuideText(subProgram);
  return (campaigns ?? [])
    .filter((c) => {
      if (!c || c.archivedAt) return false;
      if (!isGuideMonth(c.startMonth) || !isGuideMonth(c.endMonth)) return false;
      if (c.startMonth > month || c.endMonth < month) return false;
      const states = asArray<string>(c.states);
      if (states.length > 0 && !states.some((s) => normalizeGuideText(s) === st)) return false;
      const subs = asArray<string>(c.subPrograms);
      if (subs.length > 0 && !subs.some((s) => normalizeGuideText(s) === sp)) return false;
      return true;
    })
    .sort((a, b) =>
      a.startMonth !== b.startMonth
        ? a.startMonth < b.startMonth ? -1 : 1
        : a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
}

/**
 * D5a — a campaign's "Can replace" photo slot: a positive integer, or null = any photo. Anything else (absent in an old
 * fixture, 0, a non-integer) reads as null — never guessed as a specific slot.
 */
export function campaignReplaceSlot(c: { replaceSlot?: number | null } | null | undefined): number | null {
  const v = c?.replaceSlot;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null;
}

/** D5a — true when a campaign with this replaceSlot is an alternative on photo `slot`. */
export function campaignAppliesToSlot(replaceSlot: number | null, slot: number): boolean {
  return replaceSlot === null || replaceSlot === slot;
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolver (§3)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve what the outlet is expected to photograph in `month`.
 *
 * @param versions  the client's guide versions (any order)
 * @param campaigns the client's campaigns (archived / out-of-month ones are ignored)
 * @param outlet    the outlet's LIVE state / programName / programCategory
 * @param month     'YYYY-MM' — review: capture `windowKey.slice(0,7)`; rep: current IST month
 * @param applicablePhotoFields the CAMERA fields that apply to this outlet/capture, in form order
 */
export function resolveExpectedPosm(
  versions: GuideVersionInput[],
  campaigns: GuideCampaignInput[],
  outlet: GuideOutletInput,
  month: string,
  applicablePhotoFields: GuidePhotoFieldInput[],
): GuideResolution {
  if (!isGuideMonth(month)) {
    throw new Error(`Invalid guide month "${month}" — expected YYYY-MM`);
  }
  const base = {
    configured: true as const,
    month,
    versionId: null as string | null,
    validFromMonth: null as string | null,
    stateLabel: null as string | null,
    programmeLabel: null as string | null,
    posmType: null as string | null,
    slots: [] as GuideSlot[],
    warnings: [] as string[],
  };
  const outletState = trimmed(outlet?.state);
  const programName = trimmed(outlet?.programName);
  const subProgram = trimmed(outlet?.programCategory);
  const programmeText = outletProgrammeText(programName, subProgram);

  // D5 (top level): campaigns active this month whose state / sub-programme filters admit the outlet — returned
  // for EVERY status, so "Also valid this month: <campaign>" shows even when the base guide has no rule / state
  // for the outlet. The POSM type is unknown until a rule resolves → posmType/posmLabel/imageKey null + all images.
  // D5a: a campaign whose replaceSlot is beyond the outlet's photo count sits on no slot but STAYS in this list (with
  // its replaceSlot) so the UI can say "doesn't apply here" — never a silent drop (no-silent-pass-through rule).
  const active = activeGuideCampaigns(campaigns, month, outletState, subProgram);
  const campaignAlternatives = (posm: { code: string; label: string } | null): GuideCampaignAlternative[] =>
    active
      .map((c) => {
      const imgs = asRecord<string>(c.images);
      const images: Partial<Record<GuidePosmCode, string>> = {};
      for (const code of ['WINDOW', 'SELF_TALKER'] as GuidePosmCode[]) {
        if (nonEmptyString(imgs[code])) images[code] = imgs[code];
      }
      const img = posm ? imgs[posm.code] : undefined;
      return {
        campaignId: c.id,
        name: c.name,
        brandName: c.brandLabel,
        posmType: posm ? posm.code : null,
        posmLabel: posm ? posm.label : null,
        imageKey: nonEmptyString(img) ? img : null,
        images,
        replaceSlot: campaignReplaceSlot(c),
      };
    });
  const notOk = (status: GuideStatus, message: string): GuideResolution => ({
    ...base,
    campaignAlternatives: campaignAlternatives(null),
    status,
    message,
  });

  // 1. Version for the month.
  const version = pickGuideVersion(versions ?? [], month);
  if (!version) {
    const first = (versions ?? [])
      .map((v) => v?.validFromMonth)
      .filter(isGuideMonth)
      .sort()[0];
    const startsNote = first ? ` (guide starts ${formatGuideMonth(first)})` : '';
    return notOk('NO_VERSION', `No guide yet for ${formatGuideMonth(month)}${startsNote}`);
  }
  base.versionId = version.id;
  base.validFromMonth = version.validFromMonth;
  const grid: VisibilityGuideGrid = (version.grid ?? {}) as VisibilityGuideGrid;

  // 2. State.
  if (!outletState) {
    return notOk('OUTLET_STATE_MISSING', 'No guide yet — this outlet has no state set');
  }
  const row = findStateRow(grid, outletState);
  if (!row) {
    return notOk(
      'STATE_NOT_IN_GUIDE',
      programmeText ? `No guide yet for ${outletState} / ${programmeText}` : `No guide yet for ${outletState}`,
    );
  }
  base.stateLabel = row.label ?? outletState;

  // 3. Programme.
  if (!subProgram) {
    return notOk('OUTLET_PROGRAMME_MISSING', `No guide yet for ${outletState} — this outlet has no sub-programme set`);
  }
  const rule = findRule(grid, programName, subProgram);
  if (!rule) {
    return notOk('PROGRAMME_NOT_IN_GUIDE', `No guide yet for ${outletState} / ${programmeText}`);
  }
  base.programmeLabel = rule.label;
  base.posmType = rule.posmType;

  // 4. Slots.
  const brands = asArray<{ code: string; name: string }>(grid.brands);
  const posmLabel = asArray<{ code: string; label: string }>(grid.posmTypes).find((p) => p?.code === rule.posmType)?.label ?? rule.posmType;
  const images = asRecord<string>(grid.images);
  const slotFieldIds = asArray<string>(grid.slotFieldIds);
  const fields = applicablePhotoFields ?? [];
  const rowBrands = asArray<string>(asRecord<string[]>(row.brands)[rule.id]);
  const photoCount = rule.photoCount === 2 ? 2 : 1;

  const alternatives: GuideAlternative[] = active.map((c) => {
    const img = asRecord<string>(c.images)[rule.posmType];
    return {
      campaignId: c.id,
      name: c.name,
      posmLabel,
      brandName: c.brandLabel,
      imageKey: nonEmptyString(img) ? img : null,
      replaceSlot: campaignReplaceSlot(c),
    };
  });

  const where = `${base.stateLabel} / ${rule.label}`;
  const missingSlots: number[] = [];
  for (let slot = 1; slot <= photoCount; slot++) {
    const code = rowBrands[slot - 1];
    const brand = nonEmptyString(code) ? brands.find((b) => b?.code === code) ?? null : null;
    const fieldId = slotFieldIds.length > 0 ? slotFieldIds[slot - 1] ?? null : fields[slot - 1]?.id ?? null;
    const fieldLabel = fieldId ? fields.find((f) => f.id === fieldId)?.label ?? null : null;
    const img = brand ? images[guideImageKey(brand.code, rule.posmType)] : undefined;
    if (!brand) missingSlots.push(slot);
    base.slots.push({
      slot,
      fieldId,
      fieldLabel,
      expected: {
        posmType: rule.posmType,
        posmLabel,
        brandCode: brand ? brand.code : null,
        brandName: brand ? brand.name : null,
        imageKey: nonEmptyString(img) ? img : null,
      },
      // D5a: a campaign POSM can be photographed instead of the photo slot it names (null = any photo).
      alternatives: alternatives.filter((a) => campaignAppliesToSlot(a.replaceSlot, slot)).map((a) => ({ ...a })),
      message: brand ? null : `No guide yet for photo ${slot} (${where})`,
    });
  }

  if (fields.length !== photoCount) {
    base.warnings.push(`Guide expects ${plural(photoCount, 'photo')}; this capture has ${fields.length}`);
  }

  const resolvedCampaigns = campaignAlternatives({ code: rule.posmType, label: posmLabel });
  if (missingSlots.length > 0) {
    const message =
      missingSlots.length === photoCount
        ? `No guide yet for ${where}`
        : `No guide yet for photo ${missingSlots.join(' and ')} (${where})`;
    return { ...base, campaignAlternatives: resolvedCampaigns, status: 'BRAND_MISSING', message };
  }
  return { ...base, campaignAlternatives: resolvedCampaigns, status: 'OK', message: null };
}

// ─────────────────────────────────────────────────────────────────────────────
// Grid validator (§2 / §4 PUT /versions/:id) — returns plain-word errors; [] = valid
// ─────────────────────────────────────────────────────────────────────────────

const GRID_KEYS = new Set(['brands', 'posmTypes', 'images', 'programmeRules', 'stateRows', 'slotFieldIds']);

export interface GuideGridValidationOptions {
  /** The client whose guide this is — image keys must live under visibility-media/<clientId>/guide/. */
  clientId: string;
  /** When given, every `slotFieldIds` entry must be one of these (the form's CAMERA field ids). */
  photoFieldIds?: string[];
}

export function validateGuideGrid(raw: unknown, opts: GuideGridValidationOptions): string[] {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['The guide must be an object'];
  const g = raw as Record<string, unknown>;

  for (const k of Object.keys(g)) {
    if (!GRID_KEYS.has(k)) errors.push(`Unknown guide setting "${k}"`);
  }

  // Brands.
  const brandCodes = new Set<string>();
  if (!Array.isArray(g.brands)) errors.push('Brands must be a list');
  for (const [i, b] of asArray<Record<string, unknown>>(g.brands).entries()) {
    const code = b?.code;
    if (!nonEmptyString(code) || !CODE_RE.test(code)) {
      errors.push(`Brand ${i + 1}: code must use only letters, numbers, "_" or "-"`);
      continue;
    }
    if (!nonEmptyString(b.name)) errors.push(`Brand "${code}": name is required`);
    if (brandCodes.has(code)) errors.push(`Brand "${code}" is listed twice`);
    brandCodes.add(code);
  }

  // POSM types.
  const posmCodes = new Set<string>();
  if (!Array.isArray(g.posmTypes)) errors.push('POSM types must be a list');
  for (const [i, p] of asArray<Record<string, unknown>>(g.posmTypes).entries()) {
    const code = p?.code;
    if (!nonEmptyString(code) || !CODE_RE.test(code)) {
      errors.push(`POSM type ${i + 1}: code must use only letters, numbers, "_" or "-"`);
      continue;
    }
    if (!nonEmptyString(p.label)) errors.push(`POSM type "${code}": label is required`);
    if (posmCodes.has(code)) errors.push(`POSM type "${code}" is listed twice`);
    posmCodes.add(code);
  }

  // Programme rules.
  const rules = new Map<string, number>(); // id → photoCount
  const ruleMatchKeys = new Set<string>();
  if (!Array.isArray(g.programmeRules)) errors.push('Programme rules must be a list');
  for (const [i, r] of asArray<Record<string, unknown>>(g.programmeRules).entries()) {
    const id = r?.id;
    if (!nonEmptyString(id)) {
      errors.push(`Programme rule ${i + 1}: id is required`);
      continue;
    }
    const name = nonEmptyString(r.label) ? r.label : id;
    if (rules.has(id)) errors.push(`Programme rule id "${id}" is used twice`);
    if (!nonEmptyString(r.label)) errors.push(`Programme rule "${id}": label is required`);
    if (!nonEmptyString(r.subProgram)) errors.push(`Programme rule "${name}": sub-programme is required`);
    if (r.programName !== undefined && r.programName !== null && typeof r.programName !== 'string') {
      errors.push(`Programme rule "${name}": programme name must be text`);
    }
    if (!nonEmptyString(r.posmType) || !posmCodes.has(r.posmType)) {
      errors.push(`Programme rule "${name}": unknown POSM type "${String(r.posmType ?? '')}"`);
    }
    if (r.photoCount !== 1 && r.photoCount !== 2) errors.push(`Programme rule "${name}": photo count must be 1 or 2`);
    if (nonEmptyString(r.subProgram)) {
      const matchKey = `${normalizeGuideText(typeof r.programName === 'string' ? r.programName : '')}|${normalizeGuideText(r.subProgram)}`;
      if (ruleMatchKeys.has(matchKey)) {
        errors.push(`Programme rule "${name}": another rule already covers the same programme / sub-programme`);
      }
      ruleMatchKeys.add(matchKey);
    }
    if (!rules.has(id)) rules.set(id, r.photoCount === 2 ? 2 : 1);
  }

  // State rows.
  const seenStates = new Map<string, string>(); // normalized state → row label
  if (!Array.isArray(g.stateRows)) errors.push('State rows must be a list');
  for (const [i, row] of asArray<Record<string, unknown>>(g.stateRows).entries()) {
    const label = nonEmptyString(row?.label) ? row.label : `Row ${i + 1}`;
    if (!nonEmptyString(row?.label)) errors.push(`State row ${i + 1}: label is required`);
    if (row?.zone !== undefined && row?.zone !== null && typeof row?.zone !== 'string') {
      errors.push(`State row "${label}": zone must be text`);
    }
    if (!Array.isArray(row?.outletStates)) errors.push(`State row "${label}": states must be a list`);
    for (const s of asArray<unknown>(row?.outletStates)) {
      if (!nonEmptyString(s)) {
        errors.push(`State row "${label}": a state value is empty`);
        continue;
      }
      const key = normalizeGuideText(s);
      const other = seenStates.get(key);
      if (other !== undefined) {
        errors.push(
          other === label
            ? `State "${s}" is listed twice in row "${label}"`
            : `State "${s}" is in both "${other}" and "${label}" — a state may be in only one row`,
        );
      } else {
        seenStates.set(key, label);
      }
    }
    const rb = row?.brands;
    if (!rb || typeof rb !== 'object' || Array.isArray(rb)) {
      errors.push(`State row "${label}": brands must be an object`);
      continue;
    }
    for (const [ruleId, slots] of Object.entries(rb as Record<string, unknown>)) {
      if (!rules.has(ruleId)) {
        errors.push(`State row "${label}": unknown programme rule "${ruleId}"`);
        continue;
      }
      const expected = rules.get(ruleId)!;
      if (!Array.isArray(slots)) {
        errors.push(`State row "${label}": brands for rule "${ruleId}" must be a list`);
        continue;
      }
      if (slots.length !== expected) {
        errors.push(
          `State row "${label}": rule "${ruleId}" expects ${plural(expected, 'brand')} (one per photo), got ${slots.length}`,
        );
      }
      for (const [j, code] of slots.entries()) {
        if (!nonEmptyString(code) || !brandCodes.has(code)) {
          errors.push(`State row "${label}": photo ${j + 1} of rule "${ruleId}" has unknown brand "${String(code ?? '')}"`);
        }
      }
    }
  }

  // Images.
  const images = g.images;
  if (!images || typeof images !== 'object' || Array.isArray(images)) {
    errors.push('Images must be an object');
  } else {
    for (const [k, v] of Object.entries(images as Record<string, unknown>)) {
      const [brand, posm, extra] = k.split('|');
      if (extra !== undefined || !brand || !posm || !brandCodes.has(brand) || !posmCodes.has(posm)) {
        errors.push(`Image "${k}": must be "<brand>|<POSM type>" with a known brand and POSM type`);
        continue;
      }
      if (!isGuideMediaKey(v, opts.clientId)) {
        errors.push(`Image "${k}": must be an image uploaded to this client's guide`);
      }
    }
  }

  // Slot → field mapping.
  if (g.slotFieldIds !== undefined) {
    if (!Array.isArray(g.slotFieldIds)) {
      errors.push('Photo slot fields must be a list');
    } else {
      const seen = new Set<string>();
      for (const [i, f] of (g.slotFieldIds as unknown[]).entries()) {
        if (!nonEmptyString(f)) {
          errors.push(`Photo slot ${i + 1}: field id is empty`);
          continue;
        }
        if (seen.has(f)) errors.push(`Photo slot ${i + 1}: field "${f}" is used for two slots`);
        seen.add(f);
        if (opts.photoFieldIds && !opts.photoFieldIds.includes(f)) {
          errors.push(`Photo slot ${i + 1}: "${f}" is not a photo field of the capture form`);
        }
      }
      const maxSlots = Math.max(0, ...rules.values());
      if (g.slotFieldIds.length < maxSlots) {
        errors.push(`Photo slot fields: ${plural(maxSlots, 'slot')} needed, ${g.slotFieldIds.length} given`);
      }
    }
  }

  return errors;
}
