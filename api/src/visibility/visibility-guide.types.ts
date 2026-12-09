/**
 * visibility-guide.types.ts — shared, dependency-free contract for the Visibility GUIDE
 * ("what to photograph": expected POSM type + brand per photo slot, per state × programme).
 *
 * DISPLAY ONLY (D1): nothing here may influence approval, eligibility or report totals.
 * DORMANT unless a client has an enabled `VisibilityGuide` row — a client without one gets no
 * `guide` key anywhere and the resolver is never called.
 *
 * PURE: no Nest / Prisma imports. String-literal unions only (no TS enums) so the platform mirror
 * `platform/src/lib/visibility-guide-types.ts` is a byte-for-byte copy of the shapes below.
 * ⚠️ Any change here MUST be mirrored there in the same commit.
 *
 * Design: platform/docs/plans/VISIBILITY-GUIDE-DESIGN.md §2 (data model) + §3 (resolution) + §4 (API).
 */

// ─────────────────────────────────────────────────────────────────────────────
// Grid (VisibilityGuideVersion.grid JSON — a full snapshot per version)
// ─────────────────────────────────────────────────────────────────────────────

/** Default POSM types (D11). The grid carries its own list; these are what a new grid starts with. */
export const DEFAULT_GUIDE_POSM_TYPES: GuidePosmType[] = [
  { code: 'WINDOW', label: 'Window' },
  { code: 'SELF_TALKER', label: 'Self Talker' },
];

/** Campaign images are keyed by POSM type code. */
export type GuidePosmCode = 'WINDOW' | 'SELF_TALKER';

/**
 * The most photo slots a guide can have (a programme rule's photoCount is 1 or 2). A campaign's `replaceSlot` is
 * validated against the guide's own slot count (max photoCount over its versions) — this cap when it has no rule yet.
 */
export const GUIDE_MAX_PHOTO_SLOTS = 2;

export interface GuideBrand {
  /** Stable code, e.g. 'ADHO', 'CNO_BLUE'. Unique within the grid. */
  code: string;
  /** Display name, e.g. 'ADHO', 'CNO Blue'. */
  name: string;
}

export interface GuidePosmType {
  code: string;
  label: string;
}

/**
 * One configurable programme rule (D6 — ANY programme / sub-programme, e.g. Unnati, SAMT Privilege,
 * SAMT Elite, Unnati Lite, TOT). Matched on the outlet's sub-programme (`Outlet.programCategory`)
 * first, with an optional programme-name guard (`Outlet.programName`).
 */
export interface GuideProgrammeRule {
  /** Stable id used as the key in `stateRows[].brands`. Unique within the grid. */
  id: string;
  /** Optional guard on `Outlet.programName` (e.g. 'SAMT'). Absent/empty = any programme name. */
  programName?: string;
  /** Matches `Outlet.programCategory` (e.g. 'Privilege'). Required. */
  subProgram: string;
  /** Display label, e.g. 'SAMT Privilege'. */
  label: string;
  /** A code from `grid.posmTypes`. */
  posmType: string;
  /** How many photos the rule expects (Privilege = 2, others = 1). */
  photoCount: 1 | 2;
}

export interface GuideStateRow {
  /** Deck label, e.g. 'UP + UK'. */
  label: string;
  /** Optional zone label (display only), e.g. 'North'. */
  zone?: string;
  /** REAL outlet `state` values this row covers. A state may appear in only ONE row of a grid. */
  outletStates: string[];
  /**
   * Brand per photo slot, per rule: `{ <ruleId>: [<brandCode slot 1>, <brandCode slot 2>?] }`.
   * A rule absent from the map = not configured for this row (→ "No guide yet", BRAND_MISSING).
   * When present, the array length must equal the rule's photoCount.
   */
  brands: Record<string, string[]>;
}

export interface VisibilityGuideGrid {
  brands: GuideBrand[];
  posmTypes: GuidePosmType[];
  /** Reference images: `{ '<BRAND>|<POSM>': '<mediaKey under visibility-media/<client>/guide/>' }`. Missing = D7. */
  images: Record<string, string>;
  programmeRules: GuideProgrammeRule[];
  stateRows: GuideStateRow[];
  /**
   * Optional: photo slot n → capture-form CAMERA field id (`slotFieldIds[n-1]`).
   * Absent = slot n is the outlet's n-th applicable photo field in form order.
   */
  slotFieldIds?: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolver inputs
// ─────────────────────────────────────────────────────────────────────────────

/** The parts of a VisibilityGuideVersion row the resolver needs. */
export interface GuideVersionInput {
  id: string;
  validFromMonth: string; // 'YYYY-MM'
  grid: VisibilityGuideGrid;
}

/** The parts of a VisibilityGuideCampaign row the resolver needs. */
export interface GuideCampaignInput {
  id: string;
  name: string;
  brandCode?: string | null;
  brandLabel: string;
  startMonth: string; // 'YYYY-MM'
  endMonth: string; // 'YYYY-MM' inclusive
  /** Real outlet state values; empty = all states. */
  states: string[];
  /** Sub-programme values (`Outlet.programCategory`); empty = all. */
  subPrograms: string[];
  images: Partial<Record<GuidePosmCode, string>>;
  /**
   * D5a: the ONE photo slot (1-based) the campaign POSM can be photographed instead of; null / absent = any photo.
   * The campaign is an alternative only on that slot. An outlet with fewer photos gets it on no slot, but it stays in
   * the top-level `campaignAlternatives` so the UI says "doesn't apply here" (never silently dropped).
   */
  replaceSlot?: number | null;
  /** Archived campaigns never apply. ISO string or Date (DB row) both accepted. */
  archivedAt?: string | Date | null;
}

export interface GuideOutletInput {
  state: string | null | undefined;
  programName: string | null | undefined;
  /** The sub-programme (e.g. 'Privilege'). */
  programCategory: string | null | undefined;
}

/** A CAMERA field that applies to this outlet/capture, in form order. */
export interface GuidePhotoFieldInput {
  id: string;
  label: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolver output (the `guide` key on adminGetCapture / the rep guide endpoint / preview)
// ─────────────────────────────────────────────────────────────────────────────

export const GUIDE_STATUSES = [
  'OK',
  'NO_VERSION',
  'OUTLET_STATE_MISSING',
  'STATE_NOT_IN_GUIDE',
  'OUTLET_PROGRAMME_MISSING',
  'PROGRAMME_NOT_IN_GUIDE',
  'BRAND_MISSING',
] as const;
export type GuideStatus = (typeof GUIDE_STATUSES)[number];

export interface GuideExpected {
  posmType: string;
  posmLabel: string;
  /** null = no brand configured for this slot (status BRAND_MISSING; `message` on the slot says so). */
  brandCode: string | null;
  brandName: string | null;
  /** null = no reference image yet (D7) — UI shows the text + "No reference image yet". */
  imageKey: string | null;
}

export interface GuideAlternative {
  campaignId: string;
  name: string;
  posmLabel: string;
  brandName: string;
  imageKey: string | null;
  /** D5a: the photo slot this campaign can replace (null = any photo) — for the "instead of Photo n" wording. */
  replaceSlot: number | null;
}

/**
 * A campaign active this month for the outlet (state / sub-programme filters), at the TOP level of the result —
 * present for EVERY status, so "Also valid this month: <campaign>" shows even when the base guide has no rule /
 * state for the outlet. posmType / posmLabel / imageKey are known only once a programme rule resolves (status OK or
 * BRAND_MISSING); otherwise they are null and `images` carries every campaign image by POSM code.
 */
export interface GuideCampaignAlternative {
  campaignId: string;
  name: string;
  brandName: string;
  posmType: string | null;
  posmLabel: string | null;
  imageKey: string | null;
  images: Partial<Record<GuidePosmCode, string>>;
  /**
   * D5a: the photo slot this campaign can replace (null = any photo). With slots resolved, a value above the photo
   * count = "doesn't apply to this outlet" (UI says so).
   */
  replaceSlot: number | null;
}

export interface GuideSlot {
  /** 1-based photo slot. */
  slot: number;
  /** The capture-form CAMERA field this slot maps to; null when the form has no field for it. */
  fieldId: string | null;
  /** That field's label when it applies to this outlet/capture; null otherwise. */
  fieldLabel: string | null;
  expected: GuideExpected;
  /**
   * D5 / D5a: campaign POSM that can be photographed IN PLACE OF this photo ("Either … OR …") — only the campaigns whose
   * `replaceSlot` is this slot or null (any photo).
   */
  alternatives: GuideAlternative[];
  /** Plain words when this slot has no brand configured, else null. */
  message: string | null;
}

export interface GuideResolution {
  configured: true;
  /** The month resolved for ('YYYY-MM'). */
  month: string;
  versionId: string | null;
  validFromMonth: string | null;
  status: GuideStatus;
  /** Plain words when status !== 'OK' (always starts "No guide yet"); null when OK. */
  message: string | null;
  stateLabel: string | null;
  programmeLabel: string | null;
  posmType: string | null;
  /** Empty unless status is OK or BRAND_MISSING. */
  slots: GuideSlot[];
  /** e.g. "Guide expects 2 photos; this capture has 1". */
  warnings: string[];
  /**
   * Campaigns active this month for this outlet (any status; [] when none). Always set by the resolver; optional in
   * the type only so hand-built fixtures without it still compile — read it as `campaignAlternatives ?? []`.
   */
  campaignAlternatives?: GuideCampaignAlternative[];
}

// ─────────────────────────────────────────────────────────────────────────────
// API shapes (/v1/visibility/guide — §4). Dates are ISO strings on the wire.
// ─────────────────────────────────────────────────────────────────────────────

/** 409 body message when `expectedUpdatedAt` does not match (§2 Concurrency). */
export const GUIDE_CONFLICT_MESSAGE = 'Someone else just changed this guide — reload';
/** D-F2 — 400 for a version starting THIS month with no copy source (it would go live empty at once). */
export const GUIDE_CURRENT_MONTH_NEEDS_COPY =
  'A version that starts this month must copy an existing version (it goes live immediately).';
/** Owner decision 2026-11-29 — 403 on PUT /settings for anyone but a Gifsy operator. */
export const GUIDE_SWITCH_GIFSY_ONLY = 'Only Gifsy can switch the guide on or off.';

export interface GuideVersionSummary {
  id: string;
  validFromMonth: string;
  /** validFromMonth < current IST month → read-only. */
  locked: boolean;
  updatedAt: string;
  updatedById: string | null;
  updatedByName: string | null;
}

export interface GuideVersionDetail extends GuideVersionSummary {
  grid: VisibilityGuideGrid;
}

export interface GuideCampaign {
  id: string;
  name: string;
  brandCode: string | null;
  brandLabel: string;
  startMonth: string;
  endMonth: string;
  states: string[];
  subPrograms: string[];
  images: Partial<Record<GuidePosmCode, string>>;
  /** D5a: photo slot (1-based) the campaign can replace; null = any photo. */
  replaceSlot: number | null;
  archivedAt: string | null;
  /**
   * startMonth <= current IST month → only endMonth (>= current month) and replaceSlot (display-only, D5a) editable /
   * "End now".
   */
  started: boolean;
  updatedAt: string;
}

/** GET /v1/visibility/guide */
export interface GuideOverview {
  enabled: boolean;
  /** Current IST month 'YYYY-MM'. */
  currentMonth: string;
  updatedAt: string | null;
  versions: GuideVersionSummary[];
  campaigns: GuideCampaign[];
  /**
   * D5a: how many photo slots the guide has (max programme-rule photoCount over every version; GUIDE_MAX_PHOTO_SLOTS
   * when no rule exists yet) — the choices of a campaign's "Can replace" setting.
   */
  photoSlots: number;
}

export interface GuideValueCount {
  value: string;
  outlets: number;
}

/** GET /v1/visibility/guide/outlet-values?versionId= */
export interface GuideOutletValues {
  states: GuideValueCount[];
  programmes: GuideValueCount[];
  subProgrammes: GuideValueCount[];
  /** In-scope states not covered by any row of the given version (+ outlet counts). */
  unmappedStates: GuideValueCount[];
}

export type GuideAuditEntityType =
  | 'VISIBILITY_GUIDE'
  | 'VISIBILITY_GUIDE_VERSION'
  | 'VISIBILITY_GUIDE_CAMPAIGN'
  | 'VISIBILITY_GUIDE_IMAGE';

/** GET /v1/visibility/guide/history?page= */
export interface GuideHistoryRow {
  id: string;
  at: string;
  entityType: GuideAuditEntityType;
  entityId: string;
  action: string;
  actorName: string | null;
  role: string | null;
  gifsyAssumed: boolean;
  month: string | null;
  oldValue: unknown;
  newValue: unknown;
}

export interface GuideHistoryPage {
  rows: GuideHistoryRow[];
  page: number;
  total: number;
}
