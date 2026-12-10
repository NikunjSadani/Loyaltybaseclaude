/**
 * PointsEngineService — Points Compute Engine rule store (Wave 0).
 *
 * Owns the versioned, immutable `PointsRule` config CRUD. NO compute here (that is the
 * pure evaluator in points-engine.helper.ts + the compute service in later waves) and NO
 * credit wiring. This service only authors/reads/resolves rule CONFIGS.
 *
 * VERSIONING MODEL (mirrors the PointsRuleConfig contract):
 *   - A LOGICAL rule is identified by `ruleId`; each (clientId, ruleId, version) is one row.
 *   - `createDraft` seeds either a brand-new rule (new ruleId, version 1) OR the NEXT draft
 *     version of an existing rule (same ruleId, version = max+1). Only ONE open draft per
 *     ruleId at a time.
 *   - `updateDraft` mutates a row ONLY while status === 'draft'. A PUBLISHED version is never
 *     mutated — you edit a published rule by creating a new draft version and publishing it.
 *   - `publish` promotes the draft in place to 'published' and hands over from any prior published
 *     version of the same ruleId whose window overlaps (planSupersede): a prior that started EARLIER
 *     is closed the day before and STAYS published for its own window (so already-paid months keep
 *     resolving to the version that paid them); a prior the new version fully covers is archived.
 *     Several published versions of one ruleId may therefore exist, but their windows never overlap.
 *
 * TENANCY: every read is scoped via platformWide()/tenantScope() (un-assumed GIFSY_ADMIN =
 * platform-wide; everyone else — incl. assumed staff — pinned to their tenant). Writes bind
 * the rule to `user.clientId` (the assumed tenant for an operator working in a brand).
 *
 * VALIDATION: createDraft/updateDraft/publish all call validateRule() (the shared contract
 * validator in points-engine.helper.ts) and throw BadRequestException on any error. That file
 * is written by a sibling agent; until it lands this module will not compile (expected).
 */

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, PointsRule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { validateRule } from './points-engine.helper';
import { isQuarterBasis } from './points-engine.quarter';
import {
  AppliesTo,
  intersectAppliesTo,
  isUnscoped,
  kpiAppliesTo,
  normalizeAppliesTo,
} from '../common/applies-to/applies-to';
import type {
  AwardType,
  EvaluationBasis,
  PipelineNode,
  PointsRuleConfig,
  RoundingSpec,
  RuleAttachment,
  RuleInput,
  RuleStatus,
} from './points-engine.types';
import {
  CreatePointsRuleDto,
  ListPointsRulesQueryDto,
  RULE_NAME_MAX,
  UpdatePointsRuleDto,
} from './dto/points-rule.dto';

/** The config fields a create/update supplies (everything except server-owned identity). */
interface RuleConfigInput {
  effectiveFrom: string;
  effectiveTo?: string | null;
  evaluationBasis?: EvaluationBasis;
  attachsTo: RuleAttachment;
  output: { awardType: AwardType; fieldId: string };
  rounding: RoundingSpec;
  // `unknown` (not RuleInput[]/PipelineNode[]) — the DTOs type these free-form to survive the global
  // pipe's enableImplicitConversion (see dto/points-rule.dto.ts); validateRule enforces the real shape.
  inputs: unknown;
  pipeline: unknown;
}

@Injectable()
export class PointsEngineService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── tenancy ──────────────────────────────────────────────────────────────

  /** READ scope: platform-wide (un-assumed GIFSY_ADMIN) sees all; everyone else pinned. */
  private readScope(user: JwtPayload): Prisma.PointsRuleWhereInput {
    return platformWide(user) ? {} : { clientId: user.clientId };
  }

  // ─── create / update drafts ─────────────────────────────────────────────────

  /**
   * Create a DRAFT rule. Omit dto.ruleId for a brand-new rule (version 1); pass an existing
   * ruleId to add the next draft version (version = max+1). Rejects a second open draft for a
   * ruleId. Validates the full config before persisting.
   */
  async createDraft(user: JwtPayload, dto: CreatePointsRuleDto): Promise<PointsRule> {
    const clientId = user.clientId;

    let ruleId = dto.ruleId?.trim();
    let version = 1;
    // Validate the name up-front (400 on blank / too long) before any DB work.
    const suppliedName = dto.name === undefined ? undefined : normalizeRuleName(dto.name);
    let inheritedName: string | null = null;

    if (ruleId) {
      const existing = await this.prisma.pointsRule.findMany({
        where: { clientId, ruleId },
        select: { version: true, status: true, evaluationBasis: true, name: true },
      });
      if (existing.length === 0) {
        throw new NotFoundException(`No rule ${ruleId} exists for this tenant.`);
      }
      // Publishing a version closes or archives the prior versions — so a version must never switch monthly ↔
      // quarterly (that would retire the other kind of rule). A quarterly bonus is its own rule.
      assertSameBasis(existing, dto.evaluationBasis);
      if (existing.some((r) => r.status === 'draft')) {
        throw new ConflictException(
          `Rule ${ruleId} already has an open draft — edit or publish it before creating another.`,
        );
      }
      version = Math.max(...existing.map((r) => r.version)) + 1;
      // The rule's current display name (latest version's) — the new version starts with it.
      inheritedName = existing.reduce((a, b) => (b.version > a.version ? b : a)).name ?? null;
    } else {
      // Brand-new logical rule. ruleId is a distinct, caller-stable identity (separate from the
      // row's @default(cuid()) primary id), so mint one up-front.
      ruleId = `rule_${randomUUID()}`;
    }

    const config = this.buildConfig({ clientId, ruleId, version, status: 'draft' }, dto);
    this.assertValid(config);

    try {
      const isNewVersion = version > 1;
      const data = {
        ...this.toCreateData(clientId, ruleId, version, 'draft', dto, user.sub),
        // A new version starts with the rule's CURRENT name; a different supplied name is applied to every
        // version (audited, same transaction) so versions never disagree.
        name: isNewVersion ? inheritedName : suppliedName ?? null,
      };
      if (!(isNewVersion && suppliedName !== undefined && suppliedName !== inheritedName)) {
        return await this.prisma.pointsRule.create({ data });
      }
      const newName = suppliedName;
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.pointsRule.create({ data });
        await this.applyName(tx, user, created, newName, 'new_version');
        return { ...created, name: newName };
      });
    } catch (e) {
      // Two concurrent createDraft on the same ruleId can both pass the version/open-draft check above
      // (check-then-act race); the (clientId,ruleId,version) unique turns the loser into a clean 409
      // instead of a raw 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('A concurrent draft was just created for this rule — reload and retry.');
      }
      throw e;
    }
  }

  /**
   * Replace a DRAFT's config (whole-object). Only valid while status === 'draft'; a published
   * or archived row is immutable. Identity (ruleId/version) and status are not editable here.
   */
  async updateDraft(user: JwtPayload, id: string, dto: UpdatePointsRuleDto): Promise<PointsRule> {
    const row = await this.loadForWrite(user, id);
    if (row.status !== 'draft') {
      throw new BadRequestException(
        `Only a draft may be edited (rule is '${row.status}'). Create a new draft version instead.`,
      );
    }

    const config = this.buildConfig(
      { clientId: row.clientId, ruleId: row.ruleId, version: row.version, status: 'draft' },
      dto,
    );
    this.assertValid(config);
    // A draft may change monthly ↔ quarterly only while it is the rule's ONLY version.
    if (isQuarterBasis(row.evaluationBasis) !== isQuarterBasis(dto.evaluationBasis)) {
      const siblings = await this.prisma.pointsRule.findMany({
        where: { clientId: row.clientId, ruleId: row.ruleId, id: { not: row.id } },
        select: { version: true, status: true, evaluationBasis: true },
      });
      assertSameBasis(siblings, dto.evaluationBasis);
    }

    const { attachsTo } = dto;
    // Name: omitted = keep. A CHANGED name is applied to EVERY version of the logical rule through the same
    // audited path as rename (so a draft and its published siblings never disagree). The client sends `name` only
    // when the author changed it (a stale tab cannot overwrite a rename made elsewhere).
    const newName = dto.name === undefined ? undefined : normalizeRuleName(dto.name);
    return this.prisma.$transaction(async (tx) => {
      await tx.pointsRule.update({
        where: { id: row.id },
        data: {
        effectiveFrom:   toDate(dto.effectiveFrom),
        effectiveTo:     dto.effectiveTo ? toDate(dto.effectiveTo) : null,
        evaluationBasis: dto.evaluationBasis ?? 'PERIOD_AGGREGATE',
        attachsTo:       attachsTo as unknown as Prisma.InputJsonValue,
        output:          dto.output as unknown as Prisma.InputJsonValue,
        rounding:        dto.rounding as unknown as Prisma.InputJsonValue,
        inputs:          dto.inputs as unknown as Prisma.InputJsonValue,
        pipeline:        dto.pipeline as unknown as Prisma.InputJsonValue,
        // Re-denormalize from attachsTo at every write.
        kpiCode:         attachsTo.kpiCode,
        program:         attachsTo.program ?? null,
        programCategory: attachsTo.programCategory ?? null,
        },
      });
      if (newName !== undefined) await this.applyName(tx, user, row, newName, 'draft_save');
      const updated = await tx.pointsRule.findFirst({ where: { id: row.id } });
      return updated as PointsRule;
    });
  }

  // ─── rename (display-only) ──────────────────────────────────────────────────

  /**
   * Rename a logical rule WITHOUT creating a new version — works on a PUBLISHED (or archived) rule too.
   * The name is DISPLAY-ONLY metadata: it is never read by compute and is not part of the rule's identity
   * (ruleId/version), config hash, or any idempotency / source key, so changing it cannot change what a rule
   * pays or re-open a credited run. Applied to EVERY version of the logical rule (same clientId + ruleId) so the
   * Rules list / history / preview all show one name. ONLY `name` is written — `updatedAt` is NOT bumped (a raw
   * UPDATE bypasses Prisma's @updatedAt), so the list's "Updated" still means "config last changed". `null` clears
   * the name. Audited (POINTS_RULE_RENAME) with the before/after name of each version; a no-op rename writes nothing.
   */
  async rename(user: JwtPayload, id: string, rawName: string | null | undefined): Promise<PointsRule> {
    if (rawName === undefined) throw new BadRequestException('name is required (send null to clear it).');
    const name = normalizeRuleName(rawName);
    const row = await this.loadForWrite(user, id);
    return this.prisma.$transaction(async (tx) => {
      await this.applyName(tx, user, row, name, 'rename');
      const updated = await tx.pointsRule.findFirst({ where: { id: row.id } });
      return updated ?? { ...row, name };
    });
  }

  /**
   * The ONE write path for a rule name: sets `name` on every version of (clientId, ruleId) with a raw UPDATE (leaves
   * `updatedAt` untouched) and writes a POINTS_RULE_RENAME audit row — only when some version's name actually changes.
   */
  private async applyName(
    tx: Prisma.TransactionClient,
    user: JwtPayload,
    row: Pick<PointsRule, 'id' | 'clientId' | 'ruleId'>,
    name: string | null,
    via: 'rename' | 'draft_save' | 'new_version',
  ): Promise<boolean> {
    const versions = await tx.pointsRule.findMany({
      where: { clientId: row.clientId, ruleId: row.ruleId },
      select: { id: true, version: true, name: true },
    });
    if (versions.every((v) => (v.name ?? null) === name)) return false;
    await tx.$executeRaw`UPDATE "points_rules" SET "name" = ${name} WHERE "clientId" = ${row.clientId} AND "ruleId" = ${row.ruleId}`;
    await tx.auditLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'POINTS_RULE_RENAME',
        entityId: row.ruleId,
        actorId: user.sub,
        oldValues: { names: versions.map((v) => ({ version: v.version, name: v.name ?? null })) } as Prisma.InputJsonValue,
        newValues: { name } as Prisma.InputJsonValue,
        metadata: { clientId: row.clientId, ruleId: row.ruleId, viaRowId: row.id, via, versions: versions.length } as Prisma.InputJsonValue,
      },
    });
    return true;
  }

  // ─── publish ────────────────────────────────────────────────────────────────

  /**
   * Publish a DRAFT. Re-validates, then — atomically — hands over from every prior PUBLISHED version of the
   * same ruleId whose window overlaps this one (see planSupersede): a prior that started EARLIER is closed the
   * day before this version starts and STAYS published (it still pays its own window); a prior this version fully
   * covers is archived. Shapes that would leave a gap / split a quarter are refused (400, nothing written).
   * A published version's LOGIC is never mutated afterwards (only its end date may be closed by a later version).
   */
  async publish(user: JwtPayload, id: string): Promise<PointsRule> {
    const row = await this.loadForWrite(user, id);
    if (row.status === 'published') {
      throw new BadRequestException('Rule is already published.');
    }
    if (row.status === 'archived') {
      throw new BadRequestException('An archived rule cannot be published.');
    }

    // Re-validate the stored config at the publish boundary (belt-and-braces: the draft could
    // have been written before a validator tightening).
    const config = this.rowToConfig(row);
    this.assertValid(config);
    // Reconcile referenced KPI codes against the live KpiDef master so a typo can't ship a rule that
    // silently credits 0 / skips every outlet (a draft is allowed to reference a not-yet-created KPI).
    await this.assertKpiCodesExist(row.clientId, config);

    const newFrom = row.effectiveFrom;
    const newTo = row.effectiveTo; // null = open-ended

    return this.prisma.$transaction(async (tx) => {
      // Block a DIFFERENT logical rule already governing the SAME attachment (program × kpi) over an
      // overlapping window — two distinct ruleIds owning one attachment makes "which rule pays" ambiguous
      // (a null program/category is a wildcard, so it clashes with any specific one). Must archive first.
      const others = await tx.pointsRule.findMany({
        where: {
          clientId: row.clientId,
          status:   'published',
          kpiCode:  row.kpiCode,
          ruleId:   { not: row.ruleId },
          id:       { not: row.id },
        },
      });
      for (const other of others) {
        // A QUARTERLY rule and a MONTHLY rule on the same attachment never compete — they run in different
        // compute runs (YYYY-Qn vs YYYY-MM) — so only rules of the same kind clash.
        if (isQuarterBasis(other.evaluationBasis) !== isQuarterBasis(row.evaluationBasis)) continue;
        const progClash =
          other.program === row.program || other.program === null || row.program === null;
        const catClash =
          other.programCategory === row.programCategory ||
          other.programCategory === null ||
          row.programCategory === null;
        if (progClash && catClash && windowsOverlap(other.effectiveFrom, other.effectiveTo, newFrom, newTo)) {
          throw new ConflictException(
            `Another rule (${other.ruleId} v${other.version}, ${windowText(other)}) already governs ` +
              `${row.program ?? 'all programs'} × ${row.kpiCode} for an overlapping period — archive that version ` +
              `(or change this version's dates so they don't overlap) before publishing this one.`,
          );
        }
      }

      // Prior published versions of the SAME logical rule in the SAME tenant.
      const priors = await tx.pointsRule.findMany({
        where: {
          clientId: row.clientId,
          ruleId:   row.ruleId,
          status:   'published',
          id:       { not: row.id },
        },
      });

      // Never archive a rule of the OTHER kind (a monthly version must not retire a quarterly one, or vice versa).
      const otherKind = priors.filter((p) => isQuarterBasis(p.evaluationBasis) !== isQuarterBasis(row.evaluationBasis));
      if (otherKind.length > 0) {
        throw new BadRequestException(
          `This version is ${isQuarterBasis(row.evaluationBasis) ? 'quarterly' : 'monthly'} but version(s) ${otherKind
            .map((p) => `v${p.version}`)
            .join(', ')} of this rule are ${isQuarterBasis(row.evaluationBasis) ? 'monthly' : 'quarterly'} — publishing would retire them. Create a new rule for a quarterly bonus instead.`,
        );
      }
      // VERSION HAND-OVER (owner-approved 2026-12-10, replaces the 2026-11-26 VERSION_GAP confirm): a version that
      // starts LATER than a prior keeps the prior PUBLISHED for its own (now closed) window, so already-paid months
      // still resolve to the version that paid them; a version that starts on/before the prior's start replaces it
      // (archived). Shapes that would leave a gap or split a quarter are refused with a plain reason — nothing written.
      const plan = planSupersede(row, priors);
      if (plan.refusals.length > 0) {
        throw new BadRequestException(`Not published. ${plan.refusals.join(' ')}`);
      }
      for (const a of plan.actions) {
        await tx.pointsRule.update({
          where: { id: a.prior.id },
          data: a.kind === 'close' ? { effectiveTo: a.effectiveTo } : { status: 'archived', effectiveTo: a.effectiveTo },
        });
      }

      return tx.pointsRule.update({
        where: { id: row.id },
        data: { status: 'published' },
      });
    });
  }

  // ─── read ────────────────────────────────────────────────────────────────────

  /** List rules in the caller's tenant scope, newest-effective first. */
  async list(user: JwtPayload, q: ListPointsRulesQueryDto): Promise<PointsRule[]> {
    return this.prisma.pointsRule.findMany({
      where: {
        ...this.readScope(user),
        ...(q.status ? { status: q.status } : {}),
        ...(q.ruleId ? { ruleId: q.ruleId } : {}),
        ...(q.program ? { program: q.program } : {}),
        ...(q.kpiCode ? { kpiCode: q.kpiCode } : {}),
      },
      orderBy: [
        { ruleId: 'asc' },
        { version: 'desc' },
      ],
    });
  }

  /** Load one rule by id, tenant-scoped. 404 if not in the caller's scope. */
  async get(user: JwtPayload, id: string): Promise<PointsRule> {
    const row = await this.prisma.pointsRule.findFirst({
      where: { id, ...this.readScope(user) },
    });
    if (!row) throw new NotFoundException('Rule not found.');
    return row;
  }

  /**
   * Resolve the single EFFECTIVE published rule for an attachment at a period date. Used by the
   * (later-wave) compute service — takes clientId directly (no JwtPayload), so callers MUST pass
   * an already-scoped clientId.
   *
   * Matching: status='published', kpiCode exact, program/programCategory match the given value
   * OR are null (wildcard = "any"), and the period date falls inside [effectiveFrom, effectiveTo]
   * (effectiveTo null = open-ended). When several match, prefer the most SPECIFIC (non-wildcard
   * program, then programCategory), then the latest effectiveFrom, then the highest version.
   */
  async getActiveForAttachment(
    clientId: string,
    program: string | null | undefined,
    programCategory: string | null | undefined,
    kpiCode: string,
    periodDate: Date,
    /** 'MONTH' (default — every existing caller) resolves monthly rules only; 'QUARTER' resolves quarterly rules only. */
    kind: 'MONTH' | 'QUARTER' = 'MONTH',
  ): Promise<PointsRule | null> {
    const all = await this.prisma.pointsRule.findMany({
      where: {
        clientId,
        status:        'published',
        kpiCode,
        effectiveFrom: { lte: periodDate },
        AND: [
          { OR: [{ effectiveTo: null }, { effectiveTo: { gte: periodDate } }] },
          { OR: [{ program: program ?? null }, { program: null }] },
          { OR: [{ programCategory: programCategory ?? null }, { programCategory: null }] },
        ],
      },
      // Deterministic pre-sort (the JS rank below is authoritative, but this makes the input order stable).
      orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }, { ruleId: 'asc' }],
    });
    // Filtered in JS (not in the query) so the monthly lookup's query is unchanged: a monthly run never resolves a
    // quarterly rule and vice versa.
    const candidates = (all ?? []).filter((r) => isQuarterBasis(r.evaluationBasis) === (kind === 'QUARTER'));
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    // Rank by specificity → recency → version. Done in JS (Postgres NULL-ordering makes a pure
    // orderBy "prefer non-null" fragile); the candidate set per (tenant, kpi, date) is small.
    return candidates
      .slice()
      .sort((a, b) => {
        const spec = specificity(b) - specificity(a);
        if (spec !== 0) return spec;
        const from = b.effectiveFrom.getTime() - a.effectiveFrom.getTime();
        if (from !== 0) return from;
        const ver = b.version - a.version;
        if (ver !== 0) return ver;
        // Deterministic final tiebreak so two same-specificity/date/version rules never resolve by DB
        // row order (would make "which rule pays" nondeterministic). publish() already blocks this clash,
        // but defense-in-depth keeps resolution total-ordered.
        return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
      })[0];
  }

  /**
   * QUARTER resolution (audit fix 2026-11-26): a published QUARTERLY rule applies to a quarter when its effective
   * window OVERLAPS the quarter [qStart, qEnd] (not only when it is effective on the first day). Most specific
   * attachment wins; if MORE THAN ONE published version / rule overlaps at that specificity the result is a
   * `conflict` naming them — never a silent pick (the compute row becomes an ERROR with that text).
   */
  async getQuarterRuleForAttachment(
    clientId: string,
    program: string | null | undefined,
    programCategory: string | null | undefined,
    kpiCode: string,
    qStart: Date,
    qEnd: Date,
  ): Promise<{ rule: PointsRule | null; conflict?: string; notCovering?: string }> {
    const all = await this.prisma.pointsRule.findMany({
      where: {
        clientId,
        status: 'published',
        kpiCode,
        evaluationBasis: 'QUARTER',
        effectiveFrom: { lte: qEnd },
        AND: [
          { OR: [{ effectiveTo: null }, { effectiveTo: { gte: qStart } }] },
          { OR: [{ program: program ?? null }, { program: null }] },
          { OR: [{ programCategory: programCategory ?? null }, { programCategory: null }] },
        ],
      },
      orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }, { ruleId: 'asc' }],
    });
    const overlapping = (all ?? []).filter((r) => isQuarterBasis(r.evaluationBasis));
    if (overlapping.length === 0) return { rule: null };
    // OWNER DECISION (2026-11-26): a quarterly version pays a quarter only if it covers the WHOLE quarter —
    // effectiveFrom ≤ the quarter's first day AND (effectiveTo open or ≥ the quarter's last day). A version starting
    // (or ending) mid-quarter does NOT pay that quarter; the row says exactly why and how to fix it.
    const covering = overlapping.filter((r) => r.effectiveFrom <= qStart && (r.effectiveTo === null || r.effectiveTo >= qEnd));
    if (covering.length === 0) {
      return { rule: null, notCovering: overlapping.map((r) => notCoveringReason(r, qStart, qEnd)).join(' · ') };
    }
    const top = Math.max(...covering.map(specificity));
    const best = covering.filter((r) => specificity(r) === top);
    if (best.length === 1) return { rule: best[0] };
    return {
      rule: null,
      conflict:
        `More than one published quarterly rule version covers this whole quarter for ${kpiCode}: ` +
        best.map((r) => `${r.ruleId} v${r.version} (${longDay(r.effectiveFrom)} → ${r.effectiveTo ? longDay(r.effectiveTo) : 'open-ended'})`).join('; ') +
        ' — archive one so exactly one version covers the quarter.',
    };
  }

  // ─── archive ──────────────────────────────────────────────────────────────────

  /**
   * Archive a rule (draft or published) — removes it from active resolution. Idempotent.
   * Archiving a LATER version does NOT reopen the earlier version it closed (owner-approved 2026-12-10): silently
   * re-extending an old rule could start paying it for months it was deliberately ended for. The archived version's
   * window is left with no rule (compute shows "No rule"); the builder's confirm says so, and the fix is to publish
   * a new version covering those dates.
   */
  async archive(user: JwtPayload, id: string): Promise<PointsRule> {
    const row = await this.loadForWrite(user, id);
    if (row.status === 'archived') return row;
    return this.prisma.pointsRule.update({
      where: { id: row.id },
      data: { status: 'archived' },
    });
  }

  // ─── internals ─────────────────────────────────────────────────────────────────

  /** Load a row for a mutation, tenant-scoped. 404 if not in the caller's scope. */
  private async loadForWrite(user: JwtPayload, id: string): Promise<PointsRule> {
    const row = await this.prisma.pointsRule.findFirst({
      where: { id, ...this.readScope(user) },
    });
    if (!row) throw new NotFoundException('Rule not found.');
    return row;
  }

  /** Run the shared contract validator; throw 400 with the collected errors if any. */
  private assertValid(config: PointsRuleConfig): void {
    const errors = validateRule(config);
    if (errors.length > 0) {
      throw new BadRequestException({ message: 'Invalid points rule', errors });
    }
  }

  /**
   * Reconcile every KPI code a rule references against the tenant's KpiDef master. A rule's attachment
   * KPI and its achievement/target/pct input sources must be REAL, enabled KpiDef codes: a typo (wrong
   * case, stray char) otherwise resolves to an ABSENT value at compute time and — depending on the
   * input's nullAs — silently credits 0 or SKIPs every outlet, with no error surfaced. We enforce this
   * at the PUBLISH boundary (a draft may legitimately be mid-construction, referencing a KPI not yet
   * created). `segment:` sources are outlet attributes, not KPIs, so they are excluded.
   */
  private async assertKpiCodesExist(clientId: string, config: PointsRuleConfig): Promise<void> {
    const refs = collectKpiRefs(config);
    if (refs.length === 0) return;
    const defs = await this.prisma.kpiDef.findMany({
      where: { clientId, enabled: true, code: { in: refs } },
      select: { code: true, outletType: true, outletTypes: true, programs: true, subPrograms: true },
    });
    const known = new Set(defs.map((d) => d.code));
    const missing = refs.filter((c) => !known.has(c));
    if (missing.length > 0) {
      throw new BadRequestException(
        `These KPI codes are not enabled KPIs for this tenant: ${missing.join(', ')}. ` +
          'Use existing KPI codes from the Target Field Configuration — a typo would silently credit 0.',
      );
    }

    // APPLIES-TO D5: only the rule's ATTACHED KPI decides which outlets the rule pays (compute SKIPs
    // an outlet where the attached KPI is out of scope). Bonus inputs (pct:/target:/achievement:/
    // kpiCode) are just values read per outlet — a disjoint input scope is legitimate: compute masks
    // each input KPI's values by THAT KPI's scope for the outlet (points-compute.service maskByScope),
    // so an out-of-scope input reads as absent → the input's nullAs. They are NOT checked here. An
    // unscoped attached KPI or an any-program rule always passes → unscoped tenants (Deoleo) are unaffected.
    const attached = defs.find((d) => d.code === config.attachsTo?.kpiCode);
    if (!attached) return;
    const kpiScope = kpiAppliesTo(attached);
    if (isUnscoped(kpiScope)) return;

    // Case-only mismatch: the engine matches rule segments to OUTLET values EXACTLY (case-sensitive),
    // while the KPI scope (and the overlap check below) match case-insensitively. So a rule value that
    // matches NO live outlet value exactly but matches one ignoring case would pass the overlap check
    // yet never pay → reject, naming the LIVE outlet spelling(s) (what the engine actually compares
    // against — not the KPI-scope / settings-list spelling, which may differ). A value that exactly
    // matches a live outlet value is never rejected. Checked on the facets the KPI scopes.
    const segs = ruleSegmentValues(config).filter((s) => s.values.length > 0 && kpiScope[s.facet].length > 0);
    if (segs.length > 0) {
      const live = await this.liveOutletSpellings(clientId, new Set(segs.map((s) => s.facet)));
      const caseIssues: string[] = [];
      for (const { facet, label, values } of segs) {
        const liveVals = live[facet];
        for (const v of values) {
          const t = v.trim();
          if (liveVals.includes(t)) continue;
          const ci = liveVals.filter((s) => s.toUpperCase() === t.toUpperCase());
          if (ci.length > 0) {
            caseIssues.push(
              `Rule segment ${label} "${v}" must be spelled exactly ${ci.map((s) => `"${s}"`).join(' or ')}`,
            );
          }
        }
      }
      if (caseIssues.length > 0) {
        throw new BadRequestException(
          `${caseIssues.join('; ')} (as stored on this tenant's outlets) — rule segments are matched to outlet values case-sensitively, so KPI ${attached.code}'s outlets would never earn.`,
        );
      }
    }

    // Disjoint: the rule's program / programCategory (and hard outlet-type / program filters) can never
    // overlap the attached KPI's scope → every outlet would be SKIPPED at compute time.
    if (intersectAppliesTo(ruleAppliesTo(config), kpiScope) === null) {
      const parts = [
        kpiScope.outletTypes.length ? `outlet types ${kpiScope.outletTypes.join('/')}` : '',
        kpiScope.programs.length ? `programs ${kpiScope.programs.join('/')}` : '',
        kpiScope.subPrograms.length ? `sub-programs ${kpiScope.subPrograms.join('/')}` : '',
      ].filter(Boolean);
      throw new BadRequestException(
        `This rule's program / sub-program / outlet type never overlaps the scope of its KPI ${attached.code} (applies to ${parts.join('; ')}). ` +
          'No outlet could ever earn under it — change the rule attachment or the KPI scope.',
      );
    }
  }

  /**
   * Distinct LIVE (non-deleted) outlet spellings per facet for a tenant — what the engine's exact
   * segment match compares against: outlet type code, programName, programCategory. Only the requested
   * facets are queried (one DISTINCT query each).
   */
  private async liveOutletSpellings(
    clientId: string,
    facets: Set<keyof AppliesTo>,
  ): Promise<Record<keyof AppliesTo, string[]>> {
    const out: Record<keyof AppliesTo, string[]> = { outletTypes: [], programs: [], subPrograms: [] };
    const base = { clientId, deletedAt: null };
    const uniq = (xs: Array<string | null | undefined>) =>
      [...new Set(xs.map((x) => (x ?? '').trim()).filter(Boolean))];
    await Promise.all([
      facets.has('outletTypes')
        ? this.prisma.outlet
            .findMany({ where: base, distinct: ['outletTypeId'], select: { outletType: { select: { code: true } } } })
            .then((rows) => { out.outletTypes = uniq(rows.map((r) => r.outletType?.code)); })
        : null,
      facets.has('programs')
        ? this.prisma.outlet
            .findMany({ where: base, distinct: ['programName'], select: { programName: true } })
            .then((rows) => { out.programs = uniq(rows.map((r) => r.programName)); })
        : null,
      facets.has('subPrograms')
        ? this.prisma.outlet
            .findMany({ where: base, distinct: ['programCategory'], select: { programCategory: true } })
            .then((rows) => { out.subPrograms = uniq(rows.map((r) => r.programCategory)); })
        : null,
    ]);
    return out;
  }

  /** Build a PointsRuleConfig from server-owned identity + a create/update DTO. */
  private buildConfig(
    identity: { clientId: string; ruleId: string; version: number; status: RuleStatus },
    dto: RuleConfigInput,
  ): PointsRuleConfig {
    return {
      ruleId:          identity.ruleId,
      tenantId:        identity.clientId,
      version:         identity.version,
      status:          identity.status,
      effectiveFrom:   dto.effectiveFrom,
      effectiveTo:     dto.effectiveTo ?? null,
      attachsTo:       dto.attachsTo,
      evaluationBasis: dto.evaluationBasis ?? 'PERIOD_AGGREGATE',
      output:          dto.output,
      rounding:        dto.rounding,
      // Cast the free-form (`unknown`) config into the typed shape — validateRule then enforces it.
      inputs:          dto.inputs as RuleInput[],
      pipeline:        dto.pipeline as PipelineNode[],
    };
  }

  /** Reconstruct a PointsRuleConfig from a stored row (Date → YYYY-MM-DD). */
  private rowToConfig(row: PointsRule): PointsRuleConfig {
    return {
      ruleId:          row.ruleId,
      tenantId:        row.clientId,
      version:         row.version,
      status:          row.status as RuleStatus,
      effectiveFrom:   formatDate(row.effectiveFrom),
      effectiveTo:     row.effectiveTo ? formatDate(row.effectiveTo) : null,
      attachsTo:       row.attachsTo as unknown as RuleAttachment,
      evaluationBasis: row.evaluationBasis as EvaluationBasis,
      output:          row.output as unknown as { awardType: AwardType; fieldId: string },
      rounding:        row.rounding as unknown as RoundingSpec,
      inputs:          row.inputs as unknown as RuleInput[],
      pipeline:        row.pipeline as unknown as PipelineNode[],
    };
  }

  /** Map a create DTO to the Prisma create payload, denormalizing the indexed columns. */
  private toCreateData(
    clientId: string,
    ruleId: string,
    version: number,
    status: RuleStatus,
    dto: CreatePointsRuleDto,
    createdBy: string | undefined,
  ): Prisma.PointsRuleCreateInput {
    const { attachsTo } = dto;
    return {
      ruleId,
      clientId,
      version,
      status,
      effectiveFrom:   toDate(dto.effectiveFrom),
      effectiveTo:     dto.effectiveTo ? toDate(dto.effectiveTo) : null,
      evaluationBasis: dto.evaluationBasis ?? 'PERIOD_AGGREGATE',
      attachsTo:       attachsTo as unknown as Prisma.InputJsonValue,
      output:          dto.output as unknown as Prisma.InputJsonValue,
      rounding:        dto.rounding as unknown as Prisma.InputJsonValue,
      inputs:          dto.inputs as unknown as Prisma.InputJsonValue,
      pipeline:        dto.pipeline as unknown as Prisma.InputJsonValue,
      kpiCode:         attachsTo.kpiCode,
      program:         attachsTo.program ?? null,
      programCategory: attachsTo.programCategory ?? null,
      createdBy:       createdBy ?? null,
    };
  }
}

// ─── pure helpers ───────────────────────────────────────────────────────────────

const MONTH_LONG = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "15 Nov 2026" (UTC calendar day of a @db.Date). */
export function longDay(d: Date): string {
  return `${d.getUTCDate()} ${MONTH_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** DD-MM-YYYY of a @db.Date (UTC calendar day) — the format the owner reads in the builder. */
export function dmy(d: Date): string {
  return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`;
}

type VersionWindow = Pick<PointsRule, 'version' | 'effectiveFrom' | 'effectiveTo' | 'evaluationBasis'>;

/** One prior version's fate when a new version of the same rule is published. */
export type SupersedeAction<T extends VersionWindow> =
  | { kind: 'close'; prior: T; effectiveTo: Date } // stays PUBLISHED, window ends the day before the new version
  | { kind: 'archive'; prior: T; effectiveTo: Date }; // fully replaced by the new version

/** "from 1 Nov 2026 to 30 Nov 2026" / "from 1 Nov 2026 with no end date". */
export function windowText(r: Pick<PointsRule, 'effectiveFrom' | 'effectiveTo'>): string {
  return r.effectiveTo
    ? `from ${longDay(r.effectiveFrom)} to ${longDay(r.effectiveTo)}`
    : `from ${longDay(r.effectiveFrom)} with no end date`;
}

/** 1 Jan / 1 Apr / 1 Jul / 1 Oct (the FY quarter starts) of a @db.Date. */
function isQuarterStartDay(d: Date): boolean {
  return d.getUTCDate() === 1 && d.getUTCMonth() % 3 === 0;
}
/** The first day of the quarter containing `d`, and of the next quarter. */
function quarterStartsAround(d: Date): { thisQ: Date; nextQ: Date } {
  const m = d.getUTCMonth() - (d.getUTCMonth() % 3);
  return { thisQ: new Date(Date.UTC(d.getUTCFullYear(), m, 1)), nextQ: new Date(Date.UTC(d.getUTCFullYear(), m + 3, 1)) };
}

/**
 * VERSION HAND-OVER (owner-approved 2026-12-10). Decide what publishing `next` does to each prior PUBLISHED version
 * of the same rule (same kind — the caller already refused a monthly/quarterly mix). Pure; nothing is written.
 *
 *   prior does not overlap next                       → untouched
 *   next starts AFTER prior starts                    → CLOSE prior to (next start − 1), prior stays PUBLISHED
 *   next starts ON/BEFORE prior starts                → ARCHIVE prior (fully replaced; effectiveTo kept as before)
 *   next has an end date and prior runs past it       → REFUSE (nothing would cover the days after next ends)
 *   quarterly: next starts mid-quarter while closing a prior → REFUSE (the split quarter would be paid by neither)
 *   monthly: next starts mid-month while closing a prior   → REFUSE (runs resolve on the 1st, so the prior would still
 *                                                             pay that whole month — pick a month boundary)
 *
 * Result: two published versions of one rule never overlap, and publishing never opens a gap that was covered before.
 */
export function planSupersede<T extends VersionWindow>(
  next: Pick<PointsRule, 'effectiveFrom' | 'effectiveTo' | 'evaluationBasis'>,
  priors: T[],
): { actions: SupersedeAction<T>[]; refusals: string[] } {
  const newFrom = next.effectiveFrom;
  const newTo = next.effectiveTo;
  const actions: SupersedeAction<T>[] = [];
  const refusals: string[] = [];
  for (const p of [...priors].sort((a, b) => a.version - b.version)) {
    if (!windowsOverlap(p.effectiveFrom, p.effectiveTo, newFrom, newTo)) continue;
    const startsLater = newFrom.getTime() > p.effectiveFrom.getTime();
    // Tail: this version ends while the prior would have kept going → those days would lose their rule.
    if (newTo && (p.effectiveTo === null || p.effectiveTo.getTime() > newTo.getTime())) {
      refusals.push(
        `Version ${p.version} runs ${windowText(p)}, but this version ends ${longDay(newTo)} — after publishing, ` +
          `${p.effectiveTo ? `${longDay(dayAfterUtc(newTo))} to ${longDay(p.effectiveTo)}` : `${longDay(dayAfterUtc(newTo))} onwards`} ` +
          `would have no rule (version ${p.version} ${startsLater ? `would end ${longDay(dayBeforeUtc(newFrom))}` : 'would be archived'}). ` +
          (p.effectiveTo
            ? `Set this version's "Effective to" to ${longDay(p.effectiveTo)} or later, or leave it blank.`
            : `Leave this version's "Effective to" blank (no end date); to change the rule again later, publish another version then.`),
      );
      continue;
    }
    if (startsLater) {
      if (isQuarterBasis(next.evaluationBasis) && !isQuarterStartDay(newFrom)) {
        const { thisQ, nextQ } = quarterStartsAround(newFrom);
        refusals.push(
          `Version ${p.version} is quarterly and runs ${windowText(p)}. This version starts ${longDay(newFrom)}, which is not the ` +
            `first day of a quarter — the quarter starting ${longDay(thisQ)} would be split between the two versions and NEITHER would pay it. ` +
            `Start this version on ${longDay(nextQ)} (or ${longDay(thisQ)} to replace version ${p.version} for that whole quarter).`,
        );
        continue;
      }
      if (!isQuarterBasis(next.evaluationBasis) && newFrom.getUTCDate() !== 1) {
        // Monthly runs resolve the version in force on the 1st, so a mid-month start would silently not apply to its
        // own first month (version N would still pay all of it). Make the author pick a month boundary.
        const thisM = new Date(Date.UTC(newFrom.getUTCFullYear(), newFrom.getUTCMonth(), 1));
        const nextM = new Date(Date.UTC(newFrom.getUTCFullYear(), newFrom.getUTCMonth() + 1, 1));
        refusals.push(
          `This version starts ${longDay(newFrom)}, in the middle of a month. A monthly run uses the version in force on the 1st, ` +
            `so version ${p.version} would still pay all of ${MONTH_LONG[thisM.getUTCMonth()]} ${thisM.getUTCFullYear()}. ` +
            `Start this version on ${longDay(nextM)}` +
            (thisM.getTime() > p.effectiveFrom.getTime() ? ` (or ${longDay(thisM)} to take over that month too).` : '.'),
        );
        continue;
      }
      actions.push({ kind: 'close', prior: p, effectiveTo: dayBeforeUtc(newFrom) });
    } else {
      // Fully replaced. effectiveTo is set exactly as before this change (the prior's own start day).
      actions.push({ kind: 'archive', prior: p, effectiveTo: p.effectiveFrom });
    }
  }
  return { actions, refusals };
}

/** Why an overlapping quarterly version does not pay a quarter (it starts after / ends before it), with the fix. */
export function notCoveringReason(r: Pick<PointsRule, 'ruleId' | 'version' | 'effectiveFrom' | 'effectiveTo'>, qStart: Date, qEnd: Date): string {
  const who = `${r.ruleId} v${r.version}`;
  // A version closed by a later version (window entirely before this quarter) — say so, no "fix" advice.
  if (r.effectiveTo && r.effectiveTo < qStart) {
    return `Rule ${who} ended ${longDay(r.effectiveTo)}, before the quarter began ${longDay(qStart)}.`;
  }
  if (r.effectiveFrom > qStart) {
    return `Rule ${who} starts ${longDay(r.effectiveFrom)}, after the quarter began ${longDay(qStart)} — back-date its effective-from to ${longDay(qStart)} to cover this quarter.`;
  }
  return `Rule ${who} ends ${longDay(r.effectiveTo!)}, before the quarter ends ${longDay(qEnd)} — a quarterly rule must be effective for the whole quarter.`;
}

/**
 * Normalise a rule display name: trimmed; null clears it; a provided name must be non-empty after trimming and
 * ≤ RULE_NAME_MAX characters. Duplicates across rules are allowed (the UI warns).
 */
export function normalizeRuleName(raw: string | null): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') throw new BadRequestException('Rule name must be text.');
  const t = raw.replace(/\s+/g, ' ').trim();
  if (t === '') throw new BadRequestException('Rule name cannot be blank — enter a name or clear it.');
  if (t.length > RULE_NAME_MAX) {
    throw new BadRequestException(`Rule name is ${t.length} characters — the limit is ${RULE_NAME_MAX}.`);
  }
  return t;
}

/** Refuse a version whose monthly/quarterly kind differs from the rule's other versions. */
function assertSameBasis(
  others: Array<{ version: number; evaluationBasis: string | null }>,
  basis: string | null | undefined,
): void {
  const clash = others.filter((o) => isQuarterBasis(o.evaluationBasis) !== isQuarterBasis(basis));
  if (clash.length === 0) return;
  throw new BadRequestException(
    `A rule cannot switch between monthly and quarterly across versions (version(s) ${clash
      .map((c) => `v${c.version}`)
      .join(', ')} are ${isQuarterBasis(basis) ? 'monthly' : 'quarterly'}). Create a new rule for a quarterly bonus.`,
  );
}

/** More specific attachment ranks higher (exact program + category beats wildcards). */
function specificity(r: PointsRule): number {
  return (r.program != null ? 2 : 0) + (r.programCategory != null ? 1 : 0);
}

/** Parse a YYYY-MM-DD business date to a UTC-midnight Date (matches @db.Date storage). */
function toDate(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`);
}

/** Format a stored @db.Date back to YYYY-MM-DD. */
function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Every KPI code a rule references: its attachment KPI plus each input's achievement source (`kpiCode`
 * or `achievement:CODE`), `target:CODE`, and `pct:CODE`. Mirrors the evaluator's source parsing
 * (points-engine.helper resolveRaw). `segment:*` is an outlet attribute, not a KPI, so it is excluded.
 */
/**
 * The outlets a rule can EVER pay, as an AppliesTo (APPLIES-TO D5): its attachment program /
 * programCategory (null = any), narrowed by any HARD (`onFail: 'zero'`) segmentFilter on
 * `outletType` / `program` / `programCategory` (a soft skipNode/passthrough filter restricts nothing).
 * Several hard filters on one field intersect. Used only for the publish-time disjointness check.
 */
export function ruleAppliesTo(config: PointsRuleConfig): AppliesTo {
  let scope: AppliesTo = normalizeAppliesTo({
    programs: config.attachsTo?.program ? [config.attachsTo.program] : [],
    subPrograms: config.attachsTo?.programCategory ? [config.attachsTo.programCategory] : [],
  });
  const facetOf: Record<string, keyof AppliesTo> = {
    outlettype: 'outletTypes',
    program: 'programs',
    programcategory: 'subPrograms',
  };
  for (const node of config.pipeline ?? []) {
    if (node.type !== 'segmentFilter' || node.onFail !== 'zero') continue;
    const facet = facetOf[String(node.field ?? '').trim().toLowerCase()];
    if (!facet || !Array.isArray(node.allow) || node.allow.length === 0) continue;
    const filterScope: Partial<AppliesTo> = { [facet]: node.allow };
    const next = intersectAppliesTo(scope, filterScope);
    // A self-contradictory rule (its own filters disjoint) is not this check's concern — keep the
    // last non-empty scope so the KPI check still runs on something meaningful.
    if (next) scope = next;
  }
  return scope;
}

/**
 * The raw (un-normalised) segment values a rule matches outlets on, per AppliesTo facet — the same
 * sources ruleAppliesTo reads: attachment program / programCategory + every HARD segmentFilter allow
 * list on outletType / program / programCategory. Used for the publish-time case-only check.
 */
export function ruleSegmentValues(
  config: PointsRuleConfig,
): Array<{ facet: keyof AppliesTo; label: string; values: string[] }> {
  const out: Record<keyof AppliesTo, string[]> = { outletTypes: [], programs: [], subPrograms: [] };
  if (config.attachsTo?.program) out.programs.push(config.attachsTo.program);
  if (config.attachsTo?.programCategory) out.subPrograms.push(config.attachsTo.programCategory);
  const facetOf: Record<string, keyof AppliesTo> = {
    outlettype: 'outletTypes',
    program: 'programs',
    programcategory: 'subPrograms',
  };
  for (const node of config.pipeline ?? []) {
    if (node.type !== 'segmentFilter' || node.onFail !== 'zero') continue;
    const facet = facetOf[String(node.field ?? '').trim().toLowerCase()];
    if (!facet || !Array.isArray(node.allow)) continue;
    for (const v of node.allow) if (typeof v === 'string' && v.trim()) out[facet].push(v);
  }
  return [
    { facet: 'outletTypes', label: 'outlet type', values: out.outletTypes },
    { facet: 'programs', label: 'program', values: out.programs },
    { facet: 'subPrograms', label: 'sub-program', values: out.subPrograms },
  ];
}

function collectKpiRefs(config: PointsRuleConfig): string[] {
  const out = new Set<string>();
  if (config.attachsTo?.kpiCode) out.add(config.attachsTo.kpiCode);
  for (const inp of config.inputs ?? []) {
    if (inp.kpiCode) {
      out.add(inp.kpiCode);
      continue;
    }
    if (inp.source) {
      const idx = inp.source.indexOf(':');
      const kind = idx >= 0 ? inp.source.slice(0, idx) : inp.source;
      const key = idx >= 0 ? inp.source.slice(idx + 1) : '';
      if (key && (kind === 'achievement' || kind === 'target' || kind === 'pct')) out.add(key);
    }
  }
  return [...out];
}

/** The calendar day before `d` (UTC), used to close a superseded rule's window. */
function dayBeforeUtc(d: Date): Date {
  const out = new Date(d.getTime());
  out.setUTCDate(out.getUTCDate() - 1);
  return out;
}

function dayAfterUtc(d: Date): Date {
  const out = new Date(d.getTime());
  out.setUTCDate(out.getUTCDate() + 1);
  return out;
}

/**
 * Do two half-open-ish business windows overlap? A null `to` means open-ended (∞). Treated as
 * inclusive on both ends (two rules effective the SAME single day overlap).
 */
function windowsOverlap(
  aFrom: Date,
  aTo: Date | null,
  bFrom: Date,
  bTo: Date | null,
): boolean {
  const aEnd = aTo ? aTo.getTime() : Number.POSITIVE_INFINITY;
  const bEnd = bTo ? bTo.getTime() : Number.POSITIVE_INFINITY;
  return aFrom.getTime() <= bEnd && bFrom.getTime() <= aEnd;
}
