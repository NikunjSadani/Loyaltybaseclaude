/**
 * Visibility scope = visibilityConfig.outletScope (outlet TYPES; empty = NONE, D12) AND the optional
 * APPLIES-TO program / sub-program narrowing (`programs` / `subPrograms`; empty = all) —
 * platform/docs/plans/APPLIES-TO-TARGETING-PLAN.md §0, D9/D12.
 *
 * This is NOT a new matcher: the type facet keeps each caller's existing (exact `in`/`includes`)
 * check untouched, and the program facets are delegated to the shared AppliesTo helper
 * (`appliesToOutlet` in memory, `appliesToOutletWhere` in Prisma). When `programs` and
 * `subPrograms` are both empty (every tenant until an admin sets them — incl. Deoleo) the helpers
 * below are no-ops, so every caller's query / predicate is byte-identical to the pre-scope code.
 */
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { AppliesTo, AppliesToOutletFacets, appliesToOutlet, isUnscoped, normalizeAppliesTo } from '../common/applies-to/applies-to';
import { appliesToOutletWhere } from '../common/applies-to/applies-to.prisma';
import { istMonthKey } from '../common/ist-date';
import { campaignCapturedOnlyMonth, campaignRuleApplies, hasCampaignScopeConfig } from './campaigns/campaigns.contract';

/** The config slice these helpers read (programs/subPrograms tolerated absent on legacy rows). */
export interface VisibilityProgramScopeLike {
  programs?: ReadonlyArray<string> | null;
  subPrograms?: ReadonlyArray<string> | null;
  /**
   * Visibility campaigns switch (VISIBILITY-CAMPAIGNS-DESIGN.md) — ONLY `=== true` is on (isCampaignsOn). When on, an
   * outlet is in scope for month M only while it has an ACTIVE campaign membership covering M. Absent (every tenant
   * without the switch — Bajaj) → every helper below returns exactly what it returned before.
   */
  campaigns?: boolean;
  /**
   * The months campaigns ran (owner 2027-01-01): the campaign clause applies to a month iff it is inside a period
   * (campaignRuleApplies) — regardless of the switch. Absent with the switch on → every month (pre-decision behaviour).
   */
  campaignPeriods?: ReadonlyArray<{ fromMonth: string; toMonth: string | null; capturedOnlyLastMonth?: true }> | null;
  /** LEGACY first switch-on month (read as a fallback only — campaignPeriodsOf). */
  campaignsFromMonth?: string;
  /** Lasting "campaigns were ever used" marker (owner 2027-01-02) — hasCampaignScopeConfig. */
  campaignHistory?: boolean;
}

/** Which month ('YYYY-MM', IST) the campaign clause is evaluated for. Omitted → the current IST month. */
export interface VisibilityScopeMonthOpts {
  month?: string;
}

/**
 * The ACTIVE campaign membership covering `month`: not removed, fromMonth ≤ M ≤ toMonth, campaign not archived.
 * (Campaigns-on tenants only — the single definition every scope / stamping read uses.)
 */
export function visibilityCampaignMembershipWhere(month: string): Prisma.VisibilityCampaignOutletWhereInput {
  return {
    removedAt: null,
    fromMonth: { lte: month },
    toMonth: { gte: month },
    campaign: { archivedAt: null },
  };
}

/** The Outlet clause "in a live campaign for `month`" (campaigns-on tenants only). */
export function visibilityCampaignOutletWhere(month: string): Prisma.OutletWhereInput {
  return { visibilityCampaignOutlets: { some: visibilityCampaignMembershipWhere(month) } };
}

/**
 * The membership a campaign VISIT is DUE on (report, Excel, dashboards, team view, group roll-up, reminders). Normally =
 * visibilityCampaignMembershipWhere. Owner 2027-01-02: in the month campaigns were switched OFF with captures already
 * taken (the period's `capturedOnlyLastMonth`), only members whose outlet ALREADY HAS a campaign capture that month stay
 * due — uncaptured campaign outlets are dropped (standing outlets unchanged). "A campaign capture" (any campaignId) is
 * exact here: an outlet is in at most one live campaign at a time (the no-overlap rule).
 */
export function visibilityCampaignDueMembershipWhere(
  cfg: { campaignPeriods?: unknown } | null | undefined,
  month: string,
): Prisma.VisibilityCampaignOutletWhereInput {
  const base = visibilityCampaignMembershipWhere(month);
  if (!campaignCapturedOnlyMonth(cfg, month)) return base;
  return {
    ...base,
    outlet: { visibilityCaptures: { some: { windowKey: { startsWith: `${month}-` }, campaignId: { not: null } } } },
  };
}

/** The month the campaign clause uses: the explicit one, else the current IST month. */
function scopeMonth(opts: VisibilityScopeMonthOpts | undefined): string {
  return opts?.month ?? istMonthKey(new Date());
}

/**
 * `{ month }` for a caller working on a specific (possibly past) month — ONLY when the config carries campaign scope
 * information (switch on, or recorded campaign periods — a switched-off tenant's past campaign months still apply);
 * undefined otherwise, so a caller can pass it through without changing a single argument of today's calls (Bajaj).
 */
export function campaignMonthOpts(
  cfg: VisibilityProgramScopeLike | null | undefined,
  month: string,
): VisibilityScopeMonthOpts | undefined {
  return hasCampaignScopeConfig(cfg) ? { month } : undefined;
}

/**
 * The config WITHOUT the campaign clause — for month-independent capture reads (e.g. Gifsy's whole "waiting for
 * review" queue across every month), where one month's membership must not hide another month's capture. Drops the
 * switch AND the recorded periods. No campaign key present (Bajaj) → the SAME object (no copy).
 */
export function withoutCampaignScope<T extends VisibilityProgramScopeLike>(cfg: T): T {
  if (!hasCampaignScopeConfig(cfg)) return cfg;
  const { campaigns: _off, campaignPeriods: _p, campaignsFromMonth: _f, campaignHistory: _h, ...rest } = cfg;
  void _off;
  void _p;
  void _f;
  void _h;
  return rest as T;
}

/**
 * The config a LIVE (today's) rep-facing scope check uses — capture list, capture acceptance, re-capture right: the
 * switch ON → the config as-is (campaign outlets are capturable this month); the switch OFF → withoutCampaignScope
 * (owner 2027-01-02: after a switch-off no campaign outlet is ADDED any more — even when the switch-off month is kept as a
 * campaign month because campaign captures were already taken in it, S2). No campaign key (Bajaj) → the same object.
 */
export function liveCaptureScopeConfig<T extends VisibilityProgramScopeLike>(cfg: T): T {
  return cfg.campaigns === true ? cfg : withoutCampaignScope(cfg);
}

/** The program/sub-program narrowing as an AppliesTo (outletTypes always empty — outletScope owns types). */
export function visibilityProgramScope(cfg: VisibilityProgramScopeLike | null | undefined): AppliesTo {
  return normalizeAppliesTo({ programs: cfg?.programs ?? [], subPrograms: cfg?.subPrograms ?? [] });
}

/** True when the config narrows by program and/or sub-program. */
export function hasVisibilityProgramScope(cfg: VisibilityProgramScopeLike | null | undefined): boolean {
  return !isUnscoped(visibilityProgramScope(cfg));
}

/** In-memory program/sub-program check (true when unscoped). The type facet is the caller's job. */
export function visibilityProgramMatches(
  cfg: VisibilityProgramScopeLike | null | undefined,
  outlet: Pick<AppliesToOutletFacets, 'program' | 'subProgram'>,
): boolean {
  const scope = visibilityProgramScope(cfg);
  if (isUnscoped(scope)) return true;
  return appliesToOutlet(scope, { program: outlet.program, subProgram: outlet.subProgram });
}

/**
 * Merge the program/sub-program narrowing into an existing Outlet where. Unscoped → returns `base`
 * UNCHANGED (same object, byte-identical query); scoped → `{ AND: [base, programWhere] }` (never a
 * spread — `base` may carry its own OR/AND).
 *
 * CAMPAIGNS ARE ADDITIVE (owner 2027-01-01: "the outlets mapped for visibility will anyways be there; campaigns are for
 * specific months where ADDITIONAL outlets will have this visibility"). For a month inside a recorded campaign period
 * (campaignRuleApplies) the result is `{ OR: [STANDING, CAMPAIGN] }`:
 *   - STANDING = exactly the switch-off result above (today's rule, untouched);
 *   - CAMPAIGN = `base` WITHOUT its outlet-type facet (and without the programme narrowing) AND a live campaign membership
 *     covering the month. So a campaign outlet keeps every guard `base` carries — same tenant, not deleted / deactivated,
 *     KYC-approved (isActive), not Not-interested / Parked, the caller's id list / dates — but need not be of a standing
 *     outlet type or programme (that is what "additional" means).
 * Outside campaign months / tenants without the key (Bajaj) → exactly the standing result (same object when unscoped).
 */
export function withVisibilityProgramWhere(
  base: Prisma.OutletWhereInput,
  cfg: VisibilityProgramScopeLike | null | undefined,
  opts?: VisibilityScopeMonthOpts,
): Prisma.OutletWhereInput {
  const scope = visibilityProgramScope(cfg);
  const standing: Prisma.OutletWhereInput = isUnscoped(scope) ? base : { AND: [base, appliesToOutletWhere(scope)] };
  const month = scopeMonth(opts);
  if (!campaignRuleApplies(cfg, month)) return standing;
  return { OR: [standing, visibilityCampaignBranchWhere(base, month, cfg)] };
}

/**
 * The CAMPAIGN branch of the additive scope: `base` minus its outlet-type facet, AND a live membership for `month`
 * (with `cfg`: the DUE membership — visibilityCampaignDueMembershipWhere, captured-only in a switch-off month).
 * (Exported for specs and the reason helper; every caller goes through withVisibilityProgramWhere.)
 */
export function visibilityCampaignBranchWhere(
  base: Prisma.OutletWhereInput,
  month: string,
  cfg?: { campaignPeriods?: unknown } | null,
): Prisma.OutletWhereInput {
  const { outletType: _type, ...guards } = base;
  void _type;
  return { AND: [guards, { visibilityCampaignOutlets: { some: visibilityCampaignDueMembershipWhere(cfg, month) } }] };
}

/**
 * THE single "in scope for visibility" outlet rule (VISIBILITY-POSM-DESIGN.md §17, decided 2026-11-20).
 * An outlet is in scope when a rep can actually be asked to capture it:
 *   - not soft-deleted and not deactivated;
 *   - `isActive: true` — the outlet is KYC-approved. A pending outlet is created `isActive:false` and only
 *     flips on approval; the rep's capture list never shows it, so counting it would report a visit nobody
 *     could make as "Missed". (NOT_INTERESTED and PARKED outlets are always `isActive:false` too.)
 *   - kycIntent not NOT_INTERESTED / PARKED (belt-and-braces; `notIn` drops NULLs → the {null} branch);
 *   - outletType.code ∈ visibilityConfig.outletScope (empty = none) AND the optional programs/subPrograms.
 * Used by the rep capture list, the weekly reminder, the admin "outlets in scope" list, the visibility
 * report, the admin/operations dashboards and the daily digest — so every number counts the same outlets.
 * (Contrast the KYC program-health "addressable" universe, which deliberately has NO isActive filter — that
 * metric is about getting outlets through KYC; this one is about outlets already through it.)
 */
export function visibilityUniverseWhere(
  clientId: string,
  cfg: VisibilityProgramScopeLike & { outletScope: ReadonlyArray<string> },
  opts: {
    /**
     * A CLOSED period [start, end) instead of today: outlets a rep could have been asked to capture THEN —
     *   - created before `end`;
     *   - active today, or deactivated only after `start` (deactivation flips isActive off and only ever hits an
     *     active outlet);
     *   - KYC-approved before `end`: KYC approval is what brings a partner's outlets live (kyc.service approve →
     *     outlet.updateMany isActive:true), so the outlet's partner must have a KycSubmission with `approvedAt < end`.
     *     FALLBACK (stated on the Excel About sheet + the report screen): an outlet with no partner, or whose partner
     *     has no KYC submission with an approval date (imported / bulk-loaded live), has no approval timestamp —
     *     its creation date is used instead (`createdAt < end`, above). {@link VISIBILITY_NO_KYC_DATE_WHERE}.
     * Outlet type / programme / KYC intent are today's values (their history is not kept).
     * Omitted → today's universe (every other caller, and every open / not-started window).
     */
    activeDuring?: { start: Date; end: Date };
    /**
     * Campaigns-on tenants only: the month ('YYYY-MM', IST) whose live campaign membership is required. Omitted → the
     * IST month of `activeDuring.start` for a closed period, else the current IST month. Ignored when the switch is off.
     */
    month?: string;
  } = {},
): Prisma.OutletWhereInput {
  if (!opts.activeDuring) {
    return withVisibilityProgramWhere(
      visibilityUniverseBase(clientId, cfg.outletScope),
      cfg,
      opts.month !== undefined ? { month: opts.month } : undefined,
    );
  }
  const { start, end } = opts.activeDuring;
  const monthOpts = hasCampaignScopeConfig(cfg) ? { month: opts.month ?? istMonthKey(start) } : undefined;
  return withVisibilityProgramWhere(
    {
      clientId,
      deletedAt: null,
      createdAt: { lt: end },
      outletType: { code: { in: [...cfg.outletScope] } },
      AND: [
        { OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }] },
        { OR: [{ isActive: true, deactivatedAt: null }, { deactivatedAt: { gt: start } }] },
        { OR: [{ partner: { kycSubmissions: { some: { approvedAt: { lt: end } } } } }, VISIBILITY_NO_KYC_DATE_WHERE] },
      ],
    },
    cfg,
    monthOpts,
  );
}

/**
 * Outlets with NO KYC approval timestamp (no partner, or the partner has no KycSubmission with an `approvedAt` —
 * imported / bulk-loaded live). For a closed window their creation date stands in for the approval date.
 */
export const VISIBILITY_NO_KYC_DATE_WHERE: Prisma.OutletWhereInput = {
  OR: [{ partnerId: null }, { partner: { kycSubmissions: { none: { approvedAt: { not: null } } } } }],
};

/** The plain sentence the Excel About sheet and the report screen show about the fallback above. */
export const VISIBILITY_KYC_DATE_FALLBACK_NOTE =
  'For a closed window an outlet counts only if it existed and its KYC was approved before the window ended. Outlets with no KYC approval date on record (brought in already live, e.g. imported) use the date they were added instead.';

/**
 * THE per-window universe — the report screen AND the Excel "Not captured" sheet call this for every window, so both
 * count the same outlets: a CLOSED window uses the past-period rule (`activeDuring` = that window); an open or
 * not-started window uses today's rule.
 */
export function visibilityWindowUniverseWhere(
  clientId: string,
  cfg: VisibilityProgramScopeLike & { outletScope: ReadonlyArray<string> },
  window: { start: Date; end: Date; closed: boolean },
): Prisma.OutletWhereInput {
  // Campaigns-on tenants: the campaign membership is checked for THE WINDOW'S month (its IST start day's month) — a
  // past / future window is never judged by today's campaigns. Switch off → the exact calls of before.
  if (hasCampaignScopeConfig(cfg)) {
    const month = istMonthKey(window.start);
    return window.closed
      ? visibilityUniverseWhere(clientId, cfg, { activeDuring: { start: window.start, end: window.end }, month })
      : visibilityUniverseWhere(clientId, cfg, { month });
  }
  return window.closed
    ? visibilityUniverseWhere(clientId, cfg, { activeDuring: { start: window.start, end: window.end } })
    : visibilityUniverseWhere(clientId, cfg);
}

/**
 * The FLAT part of {@link visibilityUniverseWhere} (no program narrowing) — for callers that add their own keys
 * (an id list, a NOT clause) before wrapping with `withVisibilityProgramWhere`. It owns the top-level `OR`
 * (kycIntent), so a caller that needs another OR must put it under `AND`.
 */
export function visibilityUniverseBase(clientId: string, outletScope: ReadonlyArray<string>): Prisma.OutletWhereInput {
  return {
    clientId,
    deletedAt: null,
    deactivatedAt: null,
    isActive: true,
    OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
    outletType: { code: { in: [...outletScope] } },
  };
}

/** The outlet fields {@link visibilityOutOfScopeReason} reads (select these to explain a refusal). */
export const OUT_OF_SCOPE_REASON_SELECT = {
  deletedAt: true,
  deactivatedAt: true,
  isActive: true,
  kycIntent: true,
  programName: true,
  programCategory: true,
  outletType: { select: { code: true } },
} as const;

/**
 * The select for {@link visibilityOutOfScopeReason}: switch off → {@link OUT_OF_SCOPE_REASON_SELECT} itself (same
 * object, byte-identical query); a campaign month → plus the outlet's active membership covering `month` (≤ 1 row), so
 * the reason knows the campaign ADDS the outlet.
 */
export function outOfScopeReasonSelect(
  cfg: VisibilityProgramScopeLike | null | undefined,
  opts?: VisibilityScopeMonthOpts,
) {
  if (!campaignRuleApplies(cfg, scopeMonth(opts))) return OUT_OF_SCOPE_REASON_SELECT;
  return {
    ...OUT_OF_SCOPE_REASON_SELECT,
    visibilityCampaignOutlets: {
      where: visibilityCampaignMembershipWhere(scopeMonth(opts)),
      select: { id: true },
      take: 1,
    },
  } as const;
}

/**
 * True when visibility can NEVER apply to this outlet as it stands — its outlet type is not in the programme's
 * outlet scope, or its programme / sub-programme is not covered (owner 2026-11-21: "if something is not applicable,
 * hide it" — e.g. wholesalers). Checked independently of the temporary states (KYC pending, parked, deactivated…),
 * so a wholesaler whose KYC is pending is still "not applicable", not "capture once KYC is approved".
 */
export function visibilityNotApplicable(
  outlet: { programName?: string | null; programCategory?: string | null; outletType?: { code: string } | null },
  cfg: VisibilityProgramScopeLike & { outletScope: ReadonlyArray<string> },
): boolean {
  if (!outlet.outletType?.code || !cfg.outletScope.includes(outlet.outletType.code)) return true;
  return !visibilityProgramMatches(cfg, { program: outlet.programName ?? null, subProgram: outlet.programCategory ?? null });
}

/**
 * WHY an outlet is not in visibility scope, in plain words — for the 400 a rep gets and the reason shown instead of
 * the "Capture Visibility" button. This only EXPLAINS a decision: whether an outlet is in scope is always decided by
 * the database query on {@link visibilityUniverseWhere}. Checks run in the rule's order; null = no rule fails here.
 *
 * Campaign months (ADDITIVE model, owner 2027-01-01): after the outlet-level guards (removed / deactivated / Parked /
 * KYC), an outlet with a live membership covering `opts.month` is IN scope whatever its type / programme (the campaign
 * adds it). Without one, the standing rules explain it exactly as before. Read the outlet with
 * {@link outOfScopeReasonSelect} so `visibilityCampaignOutlets` holds that membership; when the field was not read the
 * outlet is treated as having none (only the standing rules). Outside campaign months → unchanged.
 */
export function visibilityOutOfScopeReason(
  outlet: {
    deletedAt?: Date | null;
    deactivatedAt?: Date | null;
    isActive?: boolean | null;
    kycIntent?: string | null;
    programName?: string | null;
    programCategory?: string | null;
    outletType?: { code: string } | null;
    visibilityCampaignOutlets?: ReadonlyArray<unknown> | null;
  },
  cfg: VisibilityProgramScopeLike & { outletScope: ReadonlyArray<string> },
  opts?: VisibilityScopeMonthOpts,
): string | null {
  if (outlet.deletedAt) return 'This outlet has been removed, so visibility cannot be captured for it.';
  if (outlet.deactivatedAt) return 'This outlet is deactivated, so visibility cannot be captured for it.';
  if (outlet.kycIntent === 'NOT_INTERESTED' || outlet.kycIntent === 'PARKED') {
    return `This outlet is marked ${outlet.kycIntent === 'PARKED' ? 'Parked' : 'Not interested'}, so visibility cannot be captured for it.`;
  }
  if (!outlet.isActive) return 'This outlet is not KYC-approved yet — visibility can be captured once its KYC is approved.';
  // A live campaign membership for the month ADDS the outlet (campaign months only).
  if (
    campaignRuleApplies(cfg, scopeMonth(opts)) &&
    !!outlet.visibilityCampaignOutlets &&
    outlet.visibilityCampaignOutlets.length > 0
  ) {
    return null;
  }
  if (!outlet.outletType?.code || !cfg.outletScope.includes(outlet.outletType.code)) {
    return `Outlet type ${outlet.outletType?.code ?? '(none)'} is not part of the visibility programme.`;
  }
  if (!visibilityProgramMatches(cfg, { program: outlet.programName ?? null, subProgram: outlet.programCategory ?? null })) {
    return "This outlet's programme / sub-programme is not part of the visibility programme.";
  }
  return null;
}

// ── Write path: validate + canonicalise + carry over (plan §4, D8) ─────────────────────────────

/** The facet ↔ settings-list ↔ Outlet column mapping for the two program facets. */
const PROGRAM_FACETS = [
  { key: 'programs', settingsKey: 'outletPrograms', column: 'programName', label: 'program' },
  { key: 'subPrograms', settingsKey: 'outletCategories', column: 'programCategory', label: 'sub-program' },
] as const;

export interface VisibilityProgramLists {
  programs: string[];
  subPrograms: string[];
}

/**
 * Resolve the `programs` / `subPrograms` lists for a visibilityConfig WRITE:
 *   - a key ABSENT (undefined / null) in `requested` → CARRY OVER the stored list unchanged (stale-tab
 *     safety: an editor that predates these fields must never wipe them) — not re-validated;
 *   - a key present → must be a string array; trimmed + ci-deduped; a value ALREADY STORED (ci) is
 *     NOT re-validated (an unchanged resend of a now-stale value never 400s); every NEW value must be in
 *     (tenant settings list ∪ distinct live outlet values), case-insensitively → else 400 listing the
 *     allowed values. An empty array clears the facet (= all).
 *   - SPELLING (D8, deterministic — audit #7): EVERY submitted value (new OR already stored) is stored in
 *     its CANONICAL spelling — the settings-list spelling, else the most common live outlet spelling.
 *     Only a stored value that is no longer valid anywhere (stale) has no canonical spelling; it keeps the
 *     SUBMITTED spelling, so a case-only edit (gold → Gold) is never a silent no-op. Matching is
 *     case-insensitive, so spelling never changes which outlets are in scope. The response returns the
 *     stored config, so the editor shows the canonical spelling that was actually saved.
 * The live-values query runs only when a requested value is not already in the settings list.
 */
export async function resolveVisibilityProgramLists(
  prisma: PrismaService,
  clientId: string,
  settingsLists: { outletPrograms?: ReadonlyArray<string> | null; outletCategories?: ReadonlyArray<string> | null },
  requested: { programs?: unknown; subPrograms?: unknown },
  stored: VisibilityProgramScopeLike | null | undefined,
): Promise<VisibilityProgramLists> {
  const out: VisibilityProgramLists = { programs: [], subPrograms: [] };
  for (const f of PROGRAM_FACETS) {
    const raw = requested[f.key];
    if (raw === undefined || raw === null) {
      out[f.key] = visibilityProgramScope(stored)[f.key];
      continue;
    }
    if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string')) {
      throw new BadRequestException(`visibilityConfig.${f.key} must be an array of strings.`);
    }
    const wanted = normalizeAppliesTo({ [f.key]: raw })[f.key];
    if (wanted.length === 0) continue;

    // Values ALREADY STORED (ci) are kept in their stored spelling and NOT re-validated — the editor
    // always resends the full lists, so a value that became stale after it was saved (program renamed
    // in settings, last outlet moved away) must never make an unrelated save 400 (mirrors the KPI
    // upsert's "unchanged resend is not re-validated"). Only NEWLY added values are validated.
    const storedByKey = new Map(visibilityProgramScope(stored)[f.key].map((s) => [s.toUpperCase(), s]));
    // ci key → canonical spelling of currently VALID values: settings list first (wins), then live
    // values by frequency. Queried only when a NEW value is not already in the settings list.
    const valid = new Map<string, string>();
    for (const v of settingsLists[f.settingsKey] ?? []) {
      const t = typeof v === 'string' ? v.trim() : '';
      if (t && !valid.has(t.toUpperCase())) valid.set(t.toUpperCase(), t);
    }
    const isNew = (v: string) => !storedByKey.has(v.toUpperCase());
    // Live values are needed whenever a submitted value (new OR stored) is not in the settings list —
    // to validate a new value, and to canonicalise a stored one to its live spelling.
    if (wanted.some((v) => !valid.has(v.toUpperCase()))) {
      const live = (await prisma.outlet.groupBy({
        by: [f.column],
        where: { clientId, deletedAt: null, [f.column]: { not: null } },
        _count: { _all: true },
      })) as unknown as Array<Record<string, unknown> & { _count: { _all: number } }>;
      const ranked = [...live].sort((a, b) => b._count._all - a._count._all);
      for (const row of ranked) {
        const v = row[f.column];
        const t = typeof v === 'string' ? v.trim() : '';
        if (t && !valid.has(t.toUpperCase())) valid.set(t.toUpperCase(), t);
      }
    }
    const unknown = wanted.filter((v) => isNew(v) && !valid.has(v.toUpperCase()));
    if (unknown.length > 0) {
      const allowed = [...valid.values()].sort((a, b) => a.localeCompare(b));
      throw new BadRequestException(
        `Unknown ${f.label}${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. ` +
          `Allowed: ${allowed.length ? allowed.join(', ') : '(none configured)'}.`,
      );
    }
    // Canonical spelling wins for every value; a stale stored value (no canonical) keeps the submitted spelling.
    out[f.key] = wanted.map((v) => valid.get(v.toUpperCase()) ?? v);
  }
  return out;
}
