import { clubVariableErrors, scratchHideTierOn } from '../tier-visibility';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AuditAction, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { endOfIstDay, startOfIstDay } from '../../common/ist-date';
import { campaignLiveState } from '../campaign-live';
import { parseCampaignSettings, switchOnSettingsGaps, switchOnSettingsWarnings } from './campaign-settings';
import { casesToHundredths, formatCases, readThreshold, thresholdLabel, unreachableBandWarnings, validateBands, validateCases, validateClubLadder } from './club-rules';
import { measureOf, type ScratchMeasure } from '../measure';
import { cleanOutletIdSamples, describeOutletIdFormat, outletIdSamplesOf, validateOutletIdFormat } from './outlet-id-format';
import type { ScratchCampaignSettings } from '../scratch.types';

/**
 * settings + the server-owned outletIdSamples (F-c): any client copy is dropped (parseCampaignSettings ignores it) and
 * the given samples are set — or the key removed when there are none.
 */
function withOutletIdSamples(settings: unknown, samples: string[]): ScratchCampaignSettings {
  const base = settings && typeof settings === 'object' && !Array.isArray(settings) ? { ...(settings as ScratchCampaignSettings) } : {};
  delete base.outletIdSamples;
  return samples.length ? { ...base, outletIdSamples: samples } : base;
}

/** "The measure can't be changed once cards exist" — 409 (the club minimums and every redemption are in that unit). */
export const MEASURE_LOCKED_MESSAGE = "The measure can't be changed once cards exist for this campaign.";

/**
 * settings + the server-owned measure (scratch/measure.ts): any client copy is dropped (parseCampaignSettings ignores
 * it) and the given measure is set — the key is left out for CASES (absent = CASES, exactly as every older campaign).
 */
function withMeasure(settings: unknown, measure: ScratchMeasure): ScratchCampaignSettings {
  const base = settings && typeof settings === 'object' && !Array.isArray(settings) ? { ...(settings as ScratchCampaignSettings) } : {};
  delete base.measure;
  return measure === 'VALUE_INR' ? { ...base, measure } : base;
}
import { loadScratchLinkPrefix } from './link-prefix';
import type {
  CreateScratchCampaignDto,
  CreateScratchClubDto,
  ScratchBandDto,
  UpdateScratchBandDto,
  UpdateScratchCampaignDto,
  UpdateScratchClubDto,
} from './dto/scratch-setup.dto';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

type CampaignRow = Prisma.ScratchCampaignGetPayload<object>;
type ClubWithBands = Prisma.ScratchClubGetPayload<{ include: { bands: true } }>;

/** Throws a 422 listing EVERY problem (message joined for the toast; `details.problems` for lists). */
function refuse(intro: string, problems: string[]): never {
  throw new UnprocessableEntityException({ message: `${intro} ${problems.join(' ')}`.trim(), details: { problems } });
}

/**
 * CASES only (club-rules readThreshold): a threshold that isn't a number is refused EXACTLY as before this campaign
 * measure existed — the ValidationPipe's 400 body `{ statusCode: 400, message: ["minCases must be a number conforming
 * to the specified constraints", …], error: "Bad Request" }`, every offending path listed.
 */
function badRequestIfNotNumber(rs: Array<{ value: number } | { error: string; badRequest?: true }>): void {
  const msgs = rs.flatMap((r) => ('error' in r && r.badRequest ? [r.error] : []));
  if (msgs.length) throw new BadRequestException(msgs);
}

const dec = (v: Prisma.Decimal | number | string): string => formatCases(casesToHundredths(v));

/**
 * Campaign / club / band setup + switch (SCRATCH-CARD-MODULE-DESIGN.md §5.1, WP-W1) — TENANT-SCOPED.
 * GIFSY_ADMIN only (assumed into the brand; enforced by the controller + ScratchFeatureGuard).
 * Every query filters by the caller's clientId; every change writes an AuditLog row in the same transaction.
 * Club identity (name, sortOrder, minCases) is LOCKED once the club has cards (M7); bands + cap are edited in place.
 * Ladder edits serialise on the campaign row (FOR UPDATE); band edits on the club row.
 */
@Injectable()
export class ScratchSetupService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── views ─────────────────────────────────────────────────────────────────

  private campaignView(c: CampaignRow) {
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      startsAt: c.startsAt.toISOString(),
      endsAt: c.endsAt.toISOString(),
      redemptionOn: c.redemptionOn,
      liveState: campaignLiveState(c, { scratchCards: true }),
      outletIdPattern: c.outletIdPattern,
      outletIdMinLen: c.outletIdMinLen,
      outletIdMaxLen: c.outletIdMaxLen,
      outletIdFormatText: describeOutletIdFormat({
        pattern: c.outletIdPattern,
        minLen: c.outletIdMinLen,
        maxLen: c.outletIdMaxLen,
        samples: outletIdSamplesOf(c.settings),
      }),
      cardPrefix: c.cardPrefix,
      /** CASES = cumulative cases (default) · VALUE_INR = total sales value in rupees (scratch/measure.ts). */
      measure: measureOf(c.settings),
      settings: c.settings,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    };
  }

  private clubView(c: ClubWithBands, cardCount: number) {
    return {
      id: c.id,
      name: c.name,
      sortOrder: c.sortOrder,
      minCases: dec(c.minCases),
      capPerOutlet: c.capPerOutlet,
      hasCards: c.hasCards,
      cardCount,
      lockedFields: c.hasCards ? ['name', 'sortOrder', 'minCases'] : [],
      bands: [...c.bands]
        .sort((a, b) => casesToHundredths(a.minCases) - casesToHundredths(b.minCases))
        .map((b) => ({ id: b.id, minCases: dec(b.minCases), cards: b.cards })),
    };
  }

  private async loadCampaign(db: Db, clientId: string, id: string): Promise<CampaignRow> {
    const c = await db.scratchCampaign.findFirst({ where: { id, clientId } });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  private async lockCampaign(tx: Tx, clientId: string, id: string): Promise<CampaignRow> {
    await tx.$queryRaw`SELECT id FROM scratch_campaigns WHERE id = ${id} AND "clientId" = ${clientId} FOR UPDATE`;
    return this.loadCampaign(tx, clientId, id);
  }

  private async clubsOf(db: Db, clientId: string, campaignId: string): Promise<ClubWithBands[]> {
    return db.scratchClub.findMany({ where: { clientId, campaignId }, include: { bands: true }, orderBy: { sortOrder: 'asc' } });
  }

  private async cardCounts(db: Db, clientId: string, campaignId: string): Promise<Map<string, number>> {
    const rows = await db.scratchDenomination.findMany({ where: { clientId, campaignId }, select: { clubId: true, totalCount: true } });
    const m = new Map<string, number>();
    for (const r of rows) m.set(r.clubId, (m.get(r.clubId) ?? 0) + r.totalCount);
    return m;
  }

  private async audit(tx: Tx, user: JwtPayload, action: AuditAction, entityType: string, entityId: string, oldValues: unknown, newValues: unknown, extra?: Record<string, unknown>) {
    await tx.auditLog.create({
      data: {
        actorId: user.sub,
        action,
        entityType,
        entityId,
        oldValues: oldValues == null ? undefined : (JSON.parse(JSON.stringify(oldValues)) as Prisma.InputJsonValue),
        newValues: newValues == null ? undefined : (JSON.parse(JSON.stringify(newValues)) as Prisma.InputJsonValue),
        metadata: { clientId: user.clientId, module: 'scratch-setup', ...(extra ?? {}) } as Prisma.InputJsonValue,
      },
    });
  }

  /** Switch-on readiness: `gaps` refuse switch-on; `warnings` are shown but do not block. */
  private readiness(c: CampaignRow, clubs: ClubWithBands[], linkPrefix: string, prefixNote: string | null, now = new Date()) {
    const m = measureOf(c.settings);
    const gaps = switchOnSettingsGaps(c.settings, linkPrefix);
    if (clubs.length === 0) gaps.push('Add at least one club.');
    gaps.push(...validateClubLadder(clubs.map((k) => ({ name: k.name, sortOrder: k.sortOrder, minCases: k.minCases, capPerOutlet: k.capPerOutlet })), m));
    for (const k of clubs) {
      for (const e of validateBands(k, k.bands, m)) gaps.push(`Club "${k.name}": ${e}`);
      if (!k.hasCards) gaps.push(`Club "${k.name}" has no cards yet — create its cards first.`);
    }
    if (c.endsAt.getTime() < now.getTime()) gaps.push('The campaign end date has passed — extend it first.');
    const warnings = [
      ...switchOnSettingsWarnings(c.settings),
      ...unreachableBandWarnings(clubs.map((k) => ({ name: k.name, minCases: k.minCases, bands: k.bands })), m),
      ...(prefixNote ? [`Outlet link address: ${prefixNote}.`] : []),
    ];
    return { gaps, warnings, linkPrefix };
  }

  // ─── campaigns ─────────────────────────────────────────────────────────────

  async listCampaigns(clientId: string) {
    const rows = await this.prisma.scratchCampaign.findMany({
      where: { clientId },
      orderBy: [{ startsAt: 'desc' }, { createdAt: 'desc' }],
      include: { _count: { select: { clubs: true, cards: true } } },
    });
    return rows.map((r) => ({ ...this.campaignView(r), clubCount: r._count.clubs, cardCount: r._count.cards }));
  }

  async getCampaign(clientId: string, id: string, callerOrigin: string) {
    const c = await this.loadCampaign(this.prisma, clientId, id);
    const [clubs, counts, link, cardRows] = await Promise.all([
      this.clubsOf(this.prisma, clientId, id),
      this.cardCounts(this.prisma, clientId, id),
      loadScratchLinkPrefix(this.prisma, clientId, callerOrigin),
      // The same count updateCampaign locks the measure on (any card row of this campaign).
      this.prisma.scratchCard.count({ where: { clientId, campaignId: id } }),
    ]);
    return {
      campaign: this.campaignView(c),
      clubs: clubs.map((k) => this.clubView(k, counts.get(k.id) ?? 0)),
      cardsExist: [...counts.values()].some((n) => n > 0),
      /** true ⇒ the measure can no longer change (the campaign has cards) — updateCampaign refuses it with 409. */
      measureLocked: (cardRows ?? 0) > 0,
      readiness: this.readiness(c, clubs, link.prefix, link.note),
    };
  }

  private dates(startDate: string, endDate: string): { startsAt: Date; endsAt: Date } {
    const s = new Date(startDate);
    const e = new Date(endDate);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) refuse('Campaign not saved:', ['Start and end dates must be real dates.']);
    const startsAt = startOfIstDay(s);
    const endsAt = endOfIstDay(e);
    if (endsAt.getTime() < startsAt.getTime()) refuse('Campaign not saved:', ['The end date is before the start date.']);
    return { startsAt, endsAt };
  }

  /** "Hide the tier from reps and outlets" for this tenant (scratch/tier-visibility.ts) — templates may not use `club`. */
  private async clubVariableProblems(clientId: string, settings: unknown): Promise<string[]> {
    if (clubVariableErrors(settings, true).length === 0) return []; // no template uses `club` — nothing to read
    const c = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
    return clubVariableErrors(settings, scratchHideTierOn(c?.features));
  }

  async createCampaign(user: JwtPayload, dto: CreateScratchCampaignDto) {
    const problems: string[] = [];
    const { startsAt, endsAt } = this.dates(dto.startDate, dto.endDate);
    const fmt = { pattern: dto.outletIdPattern || null, minLen: dto.outletIdMinLen ?? null, maxLen: dto.outletIdMaxLen ?? null };
    problems.push(...validateOutletIdFormat({ ...fmt, samples: dto.outletIdSamples }));
    const parsed = parseCampaignSettings(dto.settings ?? {});
    problems.push(...parsed.errors);
    problems.push(...(await this.clubVariableProblems(user.clientId!, parsed.settings)));
    if (problems.length) refuse('Campaign not saved:', problems);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const c = await tx.scratchCampaign.create({
          data: {
            clientId: user.clientId,
            code: dto.code,
            name: dto.name.trim(),
            startsAt,
            endsAt,
            outletIdPattern: fmt.pattern,
            outletIdMinLen: fmt.minLen,
            outletIdMaxLen: fmt.maxLen,
            cardPrefix: dto.cardPrefix,
            settings: withMeasure(
              withOutletIdSamples(parsed.settings, fmt.pattern ? cleanOutletIdSamples(dto.outletIdSamples) : []),
              dto.measure ?? 'CASES',
            ) as Prisma.InputJsonValue,
            createdById: user.sub,
          },
        });
        await this.audit(tx, user, AuditAction.CREATE, 'ScratchCampaign', c.id, null, this.campaignView(c));
        return this.campaignView(c);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Campaign code ${dto.code} is already used by another campaign of this brand.`);
      }
      throw e;
    }
  }

  async updateCampaign(user: JwtPayload, id: string, dto: UpdateScratchCampaignDto, callerOrigin: string) {
    const link = await loadScratchLinkPrefix(this.prisma, user.clientId, callerOrigin);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const old = await this.lockCampaign(tx, user.clientId, id);
        const cardCount = await tx.scratchCard.count({ where: { clientId: user.clientId, campaignId: id } });
        const problems: string[] = [];
        const data: Prisma.ScratchCampaignUpdateInput = {};

        if (dto.name !== undefined) data.name = dto.name.trim();
        if (dto.code !== undefined && dto.code !== old.code) {
          if (cardCount > 0) problems.push('The campaign code cannot change once cards exist (it is printed in redemption and payment references).');
          data.code = dto.code;
        }
        if (dto.cardPrefix !== undefined && dto.cardPrefix !== old.cardPrefix) {
          if (cardCount > 0) problems.push('The card-number prefix cannot change once cards exist.');
          data.cardPrefix = dto.cardPrefix;
        }
        if (dto.startDate !== undefined || dto.endDate !== undefined) {
          const { startsAt, endsAt } = this.dates(
            dto.startDate ?? old.startsAt.toISOString(),
            dto.endDate ?? old.endsAt.toISOString(),
          );
          data.startsAt = startsAt;
          data.endsAt = endsAt;
        }
        const fmtTouched = dto.outletIdPattern !== undefined || dto.outletIdMinLen !== undefined || dto.outletIdMaxLen !== undefined;
        // Sample IDs (F-c): replaced on a format save (dropped when the pattern is cleared), otherwise kept as stored.
        let samples = outletIdSamplesOf(old.settings);
        if (fmtTouched) {
          const fmt = {
            pattern: dto.outletIdPattern !== undefined ? dto.outletIdPattern || null : old.outletIdPattern,
            minLen: dto.outletIdMinLen !== undefined ? dto.outletIdMinLen : old.outletIdMinLen,
            maxLen: dto.outletIdMaxLen !== undefined ? dto.outletIdMaxLen : old.outletIdMaxLen,
          };
          problems.push(...validateOutletIdFormat({ ...fmt, samples: dto.outletIdSamples }));
          data.outletIdPattern = fmt.pattern;
          data.outletIdMinLen = fmt.minLen;
          data.outletIdMaxLen = fmt.maxLen;
          samples = fmt.pattern ? cleanOutletIdSamples(dto.outletIdSamples) : [];
        }
        // The measure (scratch/measure.ts) — server-owned, locked once cards exist (the club minimums and every
        // redemption are in that unit). The same value is a no-op; a settings save always keeps the stored measure.
        const oldMeasure = measureOf(old.settings);
        let measure = oldMeasure;
        if (dto.measure !== undefined && dto.measure !== oldMeasure) {
          if (cardCount > 0) throw new ConflictException(MEASURE_LOCKED_MESSAGE);
          measure = dto.measure;
        }
        const measureChanged = measure !== oldMeasure;
        let newSettings: unknown = old.settings;
        if (dto.settings !== undefined) {
          const parsed = parseCampaignSettings(dto.settings);
          problems.push(...parsed.errors);
          problems.push(...(await this.clubVariableProblems(user.clientId!, parsed.settings)));
          newSettings = parsed.settings;
        }
        if (dto.settings !== undefined || fmtTouched || measureChanged) {
          newSettings = withMeasure(withOutletIdSamples(newSettings, samples), measure);
          data.settings = newSettings as Prisma.InputJsonValue;
        }
        if (problems.length) refuse('Campaign not saved:', problems);
        // A switched-ON campaign may not lose a required setting (it would break live sends silently).
        if (old.redemptionOn) {
          const gaps = switchOnSettingsGaps(newSettings, link.prefix);
          if (gaps.length) refuse('This campaign is switched on — switch it off first, or keep these settings:', gaps);
        }
        const c = await tx.scratchCampaign.update({ where: { id: old.id }, data });
        // A measure change with clubs already set up re-reads their minimums in the new unit — said loudly.
        const clubCount = measureChanged ? await tx.scratchClub.count({ where: { clientId: user.clientId, campaignId: old.id } }) : 0;
        const warnings =
          measureChanged && clubCount > 0
            ? [
                measure === 'VALUE_INR'
                  ? `The measure is now total sales value (₹). The ${clubCount} existing club(s) keep their minimum numbers, which are now read as rupees (e.g. 10 cases → ₹10) — check every club and band minimum.`
                  : `The measure is now cumulative cases. The ${clubCount} existing club(s) keep their minimum numbers, which are now read as cases (e.g. ₹10 → 10 cases) — check every club and band minimum.`,
              ]
            : [];
        await this.audit(tx, user, AuditAction.UPDATE, 'ScratchCampaign', c.id, this.campaignView(old), this.campaignView(c), measureChanged ? { measureFrom: oldMeasure, measureTo: measure } : undefined);
        return warnings.length ? { ...this.campaignView(c), warnings } : this.campaignView(c);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Campaign code ${dto.code ?? ''} is already used by another campaign of this brand.`);
      }
      throw e;
    }
  }

  async switchCampaign(user: JwtPayload, id: string, on: boolean, callerOrigin: string) {
    const link = await loadScratchLinkPrefix(this.prisma, user.clientId, callerOrigin);
    return this.prisma.$transaction(async (tx) => {
      const old = await this.lockCampaign(tx, user.clientId, id);
      let warnings: string[] = [];
      if (on) {
        const clubs = await this.clubsOf(tx, user.clientId, id);
        const r = this.readiness(old, clubs, link.prefix, link.note);
        if (r.gaps.length) refuse('Campaign not switched on. Fix these first:', r.gaps);
        warnings = r.warnings;
      }
      if (old.redemptionOn === on) {
        return { campaign: this.campaignView(old), changed: false, warnings };
      }
      const c = await tx.scratchCampaign.update({ where: { id: old.id }, data: { redemptionOn: on } });
      await this.audit(tx, user, AuditAction.UPDATE, 'ScratchCampaign', c.id, { redemptionOn: old.redemptionOn }, { redemptionOn: on }, { switch: on ? 'ON' : 'OFF', warnings });
      return { campaign: this.campaignView(c), changed: true, warnings };
    });
  }

  // ─── clubs ─────────────────────────────────────────────────────────────────

  /**
   * A threshold typed on the setup screen → a validated number in the campaign's measure (readThreshold: a VALUE_INR
   * campaign also takes "1,00,000" / "₹ 15,000.50"), or the human reason.
   */
  private threshold(v: unknown, kind: 'club' | 'band', m: ScratchMeasure, path = 'minCases'): { value: number } | { error: string; badRequest?: true } {
    const label = thresholdLabel(kind, m);
    const r = readThreshold(v, label, m, path);
    if ('error' in r) return r;
    const e = validateCases(r.value, label);
    return e ? { error: e } : r;
  }

  private async ladderWarnings(tx: Tx, clientId: string, campaignId: string, m: ScratchMeasure): Promise<string[]> {
    const clubs = await this.clubsOf(tx, clientId, campaignId);
    return unreachableBandWarnings(clubs.map((k) => ({ name: k.name, minCases: k.minCases, bands: k.bands })), m);
  }

  async createClub(user: JwtPayload, campaignId: string, dto: CreateScratchClubDto) {
    return this.prisma.$transaction(async (tx) => {
      const campaign = await this.lockCampaign(tx, user.clientId, campaignId);
      const m = measureOf(campaign.settings);
      const existing = await this.clubsOf(tx, user.clientId, campaignId);
      const name = dto.name.trim();
      const clubMin = this.threshold(dto.minCases, 'club', m);
      const bandMins = dto.bands.map((b, i) => this.threshold(b.minCases, 'band', m, `bands.${i}.minCases`));
      badRequestIfNotNumber([clubMin, ...bandMins]);
      const problems = [clubMin, ...bandMins].flatMap((r) => ('error' in r ? [r.error] : []));
      if (problems.length) refuse('Club not saved:', problems);
      const minCases = (clubMin as { value: number }).value;
      const bandsIn = dto.bands.map((b, i) => ({ minCases: (bandMins[i] as { value: number }).value, cards: b.cards }));
      problems.push(
        ...validateClubLadder(
          [
            ...existing.map((k) => ({ name: k.name, sortOrder: k.sortOrder, minCases: k.minCases })),
            { name, sortOrder: dto.sortOrder, minCases, capPerOutlet: dto.capPerOutlet },
          ],
          m,
        ),
        ...validateBands({ minCases, capPerOutlet: dto.capPerOutlet }, bandsIn, m),
      );
      if (problems.length) refuse('Club not saved:', problems);
      const club = await tx.scratchClub.create({
        data: {
          clientId: user.clientId,
          campaignId,
          name,
          sortOrder: dto.sortOrder,
          minCases: new Prisma.Decimal(minCases.toFixed(2)),
          capPerOutlet: dto.capPerOutlet,
          bands: {
            create: bandsIn.map((b) => ({ clientId: user.clientId, minCases: new Prisma.Decimal(b.minCases.toFixed(2)), cards: b.cards })),
          },
        },
        include: { bands: true },
      });
      const view = this.clubView(club, 0);
      await this.audit(tx, user, AuditAction.CREATE, 'ScratchClub', club.id, null, view, { campaignId });
      return { club: view, warnings: await this.ladderWarnings(tx, user.clientId, campaignId, m) };
    });
  }

  /** Locks the campaign + club rows; returns the club and its campaign's measure (scratch/measure.ts). */
  private async lockClub(tx: Tx, clientId: string, clubId: string): Promise<ClubWithBands & { measure: ScratchMeasure }> {
    const head = await tx.scratchClub.findFirst({ where: { id: clubId, clientId }, select: { campaignId: true } });
    if (!head) throw new NotFoundException('Club not found.');
    const campaign = await this.lockCampaign(tx, clientId, head.campaignId);
    await tx.$queryRaw`SELECT id FROM scratch_clubs WHERE id = ${clubId} AND "clientId" = ${clientId} FOR UPDATE`;
    const club = await tx.scratchClub.findFirst({ where: { id: clubId, clientId }, include: { bands: true } });
    if (!club) throw new NotFoundException('Club not found.');
    return Object.assign(club, { measure: measureOf(campaign?.settings) });
  }

  async updateClub(user: JwtPayload, clubId: string, dto: UpdateScratchClubDto) {
    return this.prisma.$transaction(async (tx) => {
      const old = await this.lockClub(tx, user.clientId, clubId);
      const m = old.measure;
      const name = dto.name !== undefined ? dto.name.trim() : old.name;
      const sortOrder = dto.sortOrder ?? old.sortOrder;
      const oldMinH = casesToHundredths(old.minCases);
      const cap = dto.capPerOutlet ?? old.capPerOutlet;

      const problems: string[] = [];
      let minCasesH = oldMinH;
      if (dto.minCases !== undefined) {
        const r = this.threshold(dto.minCases, 'club', m);
        badRequestIfNotNumber([r]);
        if ('error' in r) problems.push(r.error);
        else minCasesH = casesToHundredths(r.value);
      }
      if (old.hasCards) {
        const locked: string[] = [];
        if (name !== old.name) locked.push('name');
        if (sortOrder !== old.sortOrder) locked.push('sort order');
        if (minCasesH !== oldMinH) locked.push(m === 'VALUE_INR' ? 'minimum sales value' : 'minimum cases');
        if (locked.length) {
          throw new ConflictException(
            `Club "${old.name}" already has cards, so its ${locked.join(', ')} cannot change. Bands and the cap can still be edited.`,
          );
        }
      }
      // A changed club minimum moves the first band with it (the first band must start at the club minimum).
      const bands = old.bands.map((b) => ({
        id: b.id,
        h: casesToHundredths(b.minCases) === oldMinH ? minCasesH : casesToHundredths(b.minCases),
        cards: b.cards,
      }));
      const others = (await this.clubsOf(tx, user.clientId, old.campaignId)).filter((k) => k.id !== old.id);
      if (!problems.length) {
        problems.push(
          ...validateClubLadder(
            [
              ...others.map((k) => ({ name: k.name, sortOrder: k.sortOrder, minCases: k.minCases })),
              { name, sortOrder, minCases: minCasesH / 100, capPerOutlet: cap },
            ],
            m,
          ),
          ...validateBands({ minCases: minCasesH / 100, capPerOutlet: cap }, bands.map((b) => ({ minCases: b.h / 100, cards: b.cards })), m),
        );
      }
      if (problems.length) refuse('Club not saved:', problems);

      const updated = await tx.scratchClub.update({
        where: { id: old.id },
        data: { name, sortOrder, minCases: new Prisma.Decimal((minCasesH / 100).toFixed(2)), capPerOutlet: cap },
      });
      const moved = bands.find((b, i) => b.h !== casesToHundredths(old.bands[i].minCases));
      if (moved) await tx.scratchBand.update({ where: { id: moved.id }, data: { minCases: new Prisma.Decimal((moved.h / 100).toFixed(2)) } });

      // Cap lowered below what some outlets already hold: allowed (they just earn nothing more) — listed loudly.
      const outletsOverCap =
        cap < old.capPerOutlet
          ? await tx.scratchOutlet.findMany({
              where: { clientId: user.clientId, clubId: old.id, cardsIssued: { gt: cap } },
              select: { outletCode: true, cardsIssued: true },
              orderBy: { outletCode: 'asc' },
            })
          : [];
      const fresh = await tx.scratchClub.findFirstOrThrow({ where: { id: updated.id }, include: { bands: true } });
      const counts = await this.cardCounts(tx, user.clientId, old.campaignId);
      const view = this.clubView(fresh, counts.get(old.id) ?? 0);
      await this.audit(tx, user, AuditAction.UPDATE, 'ScratchClub', old.id, this.clubView(old, counts.get(old.id) ?? 0), view, {
        campaignId: old.campaignId,
        outletsOverCap: outletsOverCap.length,
      });
      return {
        club: view,
        firstBandMoved: moved ? formatCases(moved.h) : null,
        outletsOverCap,
        warnings: await this.ladderWarnings(tx, user.clientId, old.campaignId, m),
      };
    });
  }

  async deleteClub(user: JwtPayload, clubId: string) {
    return this.prisma.$transaction(async (tx) => {
      const old = await this.lockClub(tx, user.clientId, clubId);
      const [cards, moves, outlets] = await Promise.all([
        tx.scratchCard.count({ where: { clientId: user.clientId, clubId } }),
        // Head office can allocate before launch (2026-12-24): after a batch cancel the club has no cards but its allocation
        // history stays (FK RESTRICT) — say so instead of a database error.
        tx.scratchAllocation.count({ where: { clientId: user.clientId, clubId } }),
        tx.scratchOutlet.count({ where: { clientId: user.clientId, clubId } }),
      ]);
      if (old.hasCards || cards > 0) throw new ConflictException(`Club "${old.name}" has cards, so it cannot be deleted.`);
      if (moves > 0) throw new ConflictException(`Cards of club "${old.name}" were allocated before, so it cannot be deleted (the allocation history is kept).`);
      if (outlets > 0) throw new ConflictException(`Club "${old.name}" already has ${outlets} outlet(s) in it, so it cannot be deleted.`);
      await tx.scratchClub.delete({ where: { id: old.id } });
      await this.audit(tx, user, AuditAction.DELETE, 'ScratchClub', old.id, this.clubView(old, 0), null, { campaignId: old.campaignId });
      return { deleted: true, id: old.id };
    });
  }

  // ─── bands (in place, whole list re-validated after each change) ───────────

  private async saveBands(
    user: JwtPayload,
    clubId: string,
    /** Gets the current bands and the campaign's measure (a typed threshold is read in it). */
    change: (bands: Array<{ id: string | null; h: number; cards: number }>, m: ScratchMeasure) => Array<{ id: string | null; h: number; cards: number }>,
    describe: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const club = await this.lockClub(tx, user.clientId, clubId);
      const before = club.bands.map((b) => ({ id: b.id as string | null, h: casesToHundredths(b.minCases), cards: b.cards }));
      const after = change(before.map((b) => ({ ...b })), club.measure);
      const problems = validateBands(club, after.map((b) => ({ minCases: b.h / 100, cards: b.cards })), club.measure);
      if (problems.length) refuse(`Bands of club "${club.name}" not saved:`, problems);

      // Apply: deletes first, then updates in two phases (temporary negative thresholds avoid the
      // (clubId, minCases) unique colliding mid-way when two bands swap), then creates.
      const keep = new Set(after.filter((b) => b.id).map((b) => b.id as string));
      for (const b of before) if (b.id && !keep.has(b.id)) await tx.scratchBand.delete({ where: { id: b.id } });
      const changed = after.filter((b) => {
        if (!b.id) return false;
        const o = before.find((x) => x.id === b.id)!;
        return o.h !== b.h || o.cards !== b.cards;
      });
      for (const [i, b] of changed.entries()) {
        await tx.scratchBand.update({ where: { id: b.id as string }, data: { minCases: new Prisma.Decimal(-(i + 1)) } });
      }
      for (const b of changed) {
        await tx.scratchBand.update({ where: { id: b.id as string }, data: { minCases: new Prisma.Decimal((b.h / 100).toFixed(2)), cards: b.cards } });
      }
      for (const b of after.filter((x) => !x.id)) {
        await tx.scratchBand.create({ data: { clientId: user.clientId, clubId, minCases: new Prisma.Decimal((b.h / 100).toFixed(2)), cards: b.cards } });
      }
      const fresh = await tx.scratchClub.findFirstOrThrow({ where: { id: clubId }, include: { bands: true } });
      const counts = await this.cardCounts(tx, user.clientId, club.campaignId);
      const view = this.clubView(fresh, counts.get(clubId) ?? 0);
      await this.audit(
        tx,
        user,
        AuditAction.UPDATE,
        'ScratchBand',
        clubId,
        { bands: before.map((b) => ({ minCases: formatCases(b.h), cards: b.cards })) },
        { bands: view.bands.map((b) => ({ minCases: b.minCases, cards: b.cards })) },
        { campaignId: club.campaignId, change: describe },
      );
      return { club: view, warnings: await this.ladderWarnings(tx, user.clientId, club.campaignId, club.measure) };
    });
  }

  /** A typed band minimum read in the campaign's measure, or a 422 "Band not saved: …". */
  private bandThresholdH(v: unknown, m: ScratchMeasure): number {
    const r = this.threshold(v, 'band', m);
    badRequestIfNotNumber([r]);
    if ('error' in r) refuse('Band not saved:', [r.error]);
    return casesToHundredths(r.value);
  }

  async addBand(user: JwtPayload, clubId: string, dto: ScratchBandDto) {
    // The threshold is read + checked in the campaign's measure inside saveBands (under the club lock).
    return this.saveBands(user, clubId, (bands, m) => [...bands, { id: null, h: this.bandThresholdH(dto.minCases, m), cards: dto.cards }], 'add');
  }

  async updateBand(user: JwtPayload, bandId: string, dto: UpdateScratchBandDto) {
    // The threshold is read + checked in the campaign's measure inside saveBands (under the club lock).
    const band = await this.prisma.scratchBand.findFirst({ where: { id: bandId, clientId: user.clientId }, select: { clubId: true } });
    if (!band) throw new NotFoundException('Band not found.');
    return this.saveBands(
      user,
      band.clubId,
      (bands, m) => {
        const b = bands.find((x) => x.id === bandId);
        if (!b) throw new NotFoundException('Band not found.');
        if (dto.minCases !== undefined) b.h = this.bandThresholdH(dto.minCases, m);
        if (dto.cards !== undefined) b.cards = dto.cards;
        return bands;
      },
      'change',
    );
  }

  async deleteBand(user: JwtPayload, bandId: string) {
    const band = await this.prisma.scratchBand.findFirst({ where: { id: bandId, clientId: user.clientId }, select: { clubId: true } });
    if (!band) throw new NotFoundException('Band not found.');
    return this.saveBands(user, band.clubId, (bands) => bands.filter((b) => b.id !== bandId), 'remove');
  }
}
