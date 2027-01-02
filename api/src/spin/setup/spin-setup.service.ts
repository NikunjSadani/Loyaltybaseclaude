/**
 * Spin-the-Wheel — campaign setup (SPIN-WHEEL-MODULE-PLAN.md §7.3, §7.4, §14.1–14.3). Gifsy admin working in a client.
 *
 * Every write: lock the campaign FOR UPDATE (with its rules and gifts) → compare `version` → ask the CORE rule → save →
 * SpinChange, all in one transaction. No rule is decided here; this file only gathers the numbers the core rules need.
 * Everything returned holds win chances, caps and stock, so it must never be reused for a client, sales or outlet screen.
 */
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type SpinCampaign, type SpinPrize, type SpinRule, type SpinTier } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import type { StoredObjectStream } from '../../storage/storage.service';
import { StorageService } from '../../storage/storage.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  checkCampaignAction,
  checkCapEdit,
  checkChance,
  checkDatesEdit,
  checkRetireGift,
  checkStockEdit,
  countUnchosenByTier,
  effectiveCampaignState,
  effectiveClaimStatusSql,
  freeUnits,
  isCampaignStopped,
  lockSpinRows,
  normaliseCampaignCode,
  readDbClock,
  switchOnGaps,
  textKeyOf,
  tierStock,
  type SpinCampaignAction,
  type SpinLockedRows,
  type SpinTemplates,
} from '../core';
import type {
  CloseSpinCampaignDto,
  CreateSpinCampaignDto,
  CreateSpinPrizeDto,
  CreateSpinRuleDto,
  CreateSpinTierDto,
  SpinReasonDto,
  UpdateSpinCampaignDto,
  UpdateSpinPrizeDto,
  UpdateSpinRuleDto,
  UpdateSpinTierDto,
} from './dto/spin-setup.dto';
import {
  checkSpinImage,
  isSpinPublicImageKey,
  setupImageUrl,
  SPIN_IMAGE_MAX_BYTES,
  SPIN_IMAGE_MIMES,
  SPIN_LOOK_IMAGES,
  spinImageFolder,
  type SpinLookImageSlot,
} from './spin-images';
import { cleanColours, cleanLabels } from './spin-look';
import { runFacts, type FactPair } from './run-facts';
import { spinPublicUrl } from './spin-public-url';
import { assertFresh, diffOf, gifsyClientOf, must, needsConfirmation, recordChange, refuseAll, spinWrite, type Tx } from './spin-write';

type Db = PrismaService | Tx;

interface ListPair extends FactPair {
  zoneName: string;
  spinsUsed: number;
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);
const dateOf = (s: string | null): Date | null => (s == null ? null : new Date(s));
const textOrNull = (s: string | null): string | null => s?.trim() || null;

function nameOf(raw: string, what: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) refuseAll([`Enter the ${what} name.`]);
  return name;
}

/** Colours or labels from the screen, or a 422 listing every bad one. */
function lookValues(r: ReturnType<typeof cleanColours>): Record<string, string> {
  if ('errors' in r) refuseAll(r.errors);
  return r.values;
}

const TIER_FIELDS = (t: SpinTier) => ({ name: t.name, sortOrder: t.sortOrder, colours: t.colours });
const RULE_FIELDS = (r: SpinRule) => ({ tierId: r.tierId, zoneName: r.zoneName, winChanceBp: r.winChanceBp, cap: r.cap });
const PRIZE_FIELDS = (p: SpinPrize) => ({ tierId: p.tierId, name: p.name, description: p.description, valuePaise: p.valuePaise, stock: p.stock, sortOrder: p.sortOrder });

@Injectable()
export class SpinSetupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  // ── Reads ───────────────────────────────────────────────────────────────────────────────────

  private campaignView(c: SpinCampaign, now: Date) {
    const look = asRecord(c.look);
    const images = Object.fromEntries(
      Object.entries(SPIN_LOOK_IMAGES).map(([slot, key]) => [slot, setupImageUrl(look[key] as string | undefined)]),
    ) as Record<SpinLookImageSlot, string | null>;
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      status: c.status,
      /** What is true right now: STOPPED | DRAFT | PAUSED | NOT_STARTED | LIVE. */
      state: effectiveCampaignState(c, true, now),
      startAt: c.startAt,
      endAt: c.endAt,
      liveAt: c.liveAt,
      pausedAt: c.pausedAt,
      closedAt: c.closedAt,
      closeReason: c.closeReason,
      closedForfeited: c.closedForfeited,
      colours: asRecord(look.colours),
      labels: asRecord(look.labels),
      images,
      templates: asRecord(c.templates) as SpinTemplates,
      terms: c.terms,
      consentText: c.consentText,
      taxRecorded: c.taxRecordedAt != null,
      /** The CA's answer (plan §15, POST spin/delivery/…/tax). Null until recorded; then gifts may be sent. */
      tax:
        c.taxRecordedAt == null
          ? null
          : { treatment: c.taxTreatment, note: (asRecord(c.taxDetails).note as string | undefined) ?? null, recordedAt: c.taxRecordedAt, recordedByName: null as string | null },
      version: c.version,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  }

  /** Outlets and spins of every tier + zone in the list. */
  private listPairs(db: Db, clientId: string, campaignId: string): Promise<ListPair[]> {
    return db.$queryRaw<ListPair[]>`
      SELECT e."tierId", e."zoneKey", min(e."zoneName") AS "zoneName", count(*)::int AS outlets,
             sum(e."spinsTotal")::float8 AS "spinsTotal", sum(e."spinsUsed")::float8 AS "spinsUsed",
             count(*) FILTER (WHERE w.id IS NULL)::int AS open,
             count(*) FILTER (WHERE w.id IS NULL AND e."winChanceBp" > 0)::int AS "openOwn",
             count(*) FILTER (WHERE w.id IS NULL AND e."winChanceBp" IS NULL)::int AS "openByRule",
             count(*) FILTER (WHERE w.id IS NULL AND e."winChanceBp" > 0 AND e."spinsTotal" > e."spinsUsed")::int AS "ableOwn",
             count(*) FILTER (WHERE w.id IS NULL AND e."winChanceBp" IS NULL AND e."spinsTotal" > e."spinsUsed")::int AS "ableByRule"
        FROM spin_entries e LEFT JOIN spin_wins w ON w."entryId" = e.id
       WHERE e."clientId" = ${clientId} AND e."campaignId" = ${campaignId}
       GROUP BY e."tierId", e."zoneKey" ORDER BY e."tierId", e."zoneKey"`;
  }

  async listCampaigns(user: JwtPayload) {
    const clientId = gifsyClientOf(user);
    const now = await readDbClock(this.prisma);
    const [campaigns, entries, wins] = await Promise.all([
      this.prisma.spinCampaign.findMany({ where: { clientId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      this.prisma.spinEntry.groupBy({ by: ['campaignId'], where: { clientId }, _count: true, _sum: { spinsTotal: true, spinsUsed: true } }),
      this.prisma.spinWin.groupBy({ by: ['campaignId'], where: { clientId }, _count: true }),
    ]);
    const entriesOf = new Map(entries.map((e) => [e.campaignId, e]));
    const winsOf = new Map(wins.map((w) => [w.campaignId, w._count]));
    return {
      items: campaigns.map((c) => {
        const { id, code, name, status, state, startAt, endAt, closedAt, images, version, createdAt } = this.campaignView(c, now);
        const e = entriesOf.get(c.id);
        return {
          id, code, name, status, state, startAt, endAt, closedAt, images, version, createdAt,
          outlets: e?._count ?? 0,
          spinsTotal: e?._sum.spinsTotal ?? 0,
          spinsUsed: e?._sum.spinsUsed ?? 0,
          winners: winsOf.get(c.id) ?? 0,
        };
      }),
    };
  }

  async getCampaign(user: JwtPayload, id: string, trustedVisitorIp: boolean) {
    const clientId = gifsyClientOf(user);
    const where = { clientId, campaignId: id };
    const c = await this.prisma.spinCampaign.findFirst({ where: { id, clientId } });
    if (!c) throw new NotFoundException('Campaign not found.');
    const now = await readDbClock(this.prisma);
    const [tiers, rules, prizes, pairs, unchosenByTier, claims, domains, taxBy] = await Promise.all([
      this.prisma.spinTier.findMany({ where, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.spinRule.findMany({ where, orderBy: { zoneKey: 'asc' } }),
      this.prisma.spinPrize.findMany({ where, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
      this.listPairs(this.prisma, clientId, id),
      countUnchosenByTier(this.prisma, { ...where, now }),
      this.prisma.$queryRaw<{ status: string; n: number }[]>`
        SELECT ${effectiveClaimStatusSql('w', 'c', now)} AS status, count(*)::int AS n
          FROM spin_wins w JOIN spin_campaigns c ON c.id = w."campaignId"
         WHERE w."clientId" = ${clientId} AND w."campaignId" = ${id} GROUP BY 1`,
      this.prisma.clientDomain.findMany({ where: { clientId }, select: { domain: true, isPrimary: true } }),
      c.taxRecordedById ? this.prisma.user.findUnique({ where: { id: c.taxRecordedById }, select: { name: true } }) : null,
    ]);
    const view = this.campaignView(c, now);
    const pairOf = new Map(pairs.map((p) => [`${p.tierId}|${p.zoneKey}`, p]));
    return {
      campaign: { ...view, tax: view.tax && { ...view.tax, recordedByName: taxBy?.name ?? null } },
      /** The full link for outlets, or null when the client has no primary address. */
      publicUrl: spinPublicUrl(domains, clientId, c.code),
      runFacts: runFacts({
        stopped: isCampaignStopped(c, now),
        tiers,
        rules,
        prizes,
        pairs,
        unchosenByTier,
        chosenNotSubmitted: sum(claims.filter((x) => x.status === 'CHOSEN' || x.status === 'SENT_BACK').map((x) => x.n)),
      }),
      totals: {
        outlets: sum(pairs.map((p) => p.outlets)),
        spinsTotal: sum(pairs.map((p) => p.spinsTotal)),
        spinsUsed: sum(pairs.map((p) => p.spinsUsed)),
        winners: sum(claims.map((x) => x.n)),
        /** Winners who have not chosen a gift: they lose it if the campaign stops now. */
        unchosenWinners: sum([...unchosenByTier.values()]),
        claims: Object.fromEntries(claims.map((x) => [x.status, x.n])),
      },
      tiers: tiers.map((t) => {
        const ofTier = prizes.filter((p) => p.tierId === t.id);
        const tierRules = rules.filter((r) => r.tierId === t.id);
        return {
          id: t.id,
          ...TIER_FIELDS(t),
          version: t.version,
          /** Active gifts only: { stock, reserved, free }. */
          units: tierStock(ofTier),
          caps: sum(tierRules.map((r) => r.cap)),
          winners: sum(tierRules.map((r) => r.winners)),
          unchosenWinners: unchosenByTier.get(t.id) ?? 0,
          rules: tierRules.map((r) => {
            const p = pairOf.get(`${t.id}|${r.zoneKey}`);
            return { id: r.id, zoneName: r.zoneName, winChanceBp: r.winChanceBp, cap: r.cap, winners: r.winners, version: r.version, outlets: p?.outlets ?? 0 };
          }),
          prizes: ofTier.map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description,
            imageUrl: setupImageUrl(p.imageKey),
            valuePaise: Number(p.valuePaise),
            stock: p.stock,
            reserved: p.reserved,
            lostUnits: p.lostUnits,
            free: freeUnits(p),
            sortOrder: p.sortOrder,
            retiredAt: p.retiredAt,
            version: p.version,
          })),
        };
      }),
      /** What still blocks switching on; empty = ready. Null once it has stopped. */
      switchOnGaps: isCampaignStopped(c, now)
        ? null
        : switchOnGaps({ campaign: { ...c, templates: asRecord(c.templates) }, tiers, prizes, rules, listPairs: pairs, unchosenByTier, trustedVisitorIp, now }),
    };
  }

  /** A campaign or gift image of this client. Refuses every other key, PAN photos included. */
  async openImage(user: JwtPayload, key: string): Promise<StoredObjectStream> {
    const clientId = gifsyClientOf(user);
    if (!isSpinPublicImageKey(key, clientId)) throw new NotFoundException('Image not found.');
    const obj = await this.storage.openBoundedObject(key, SPIN_IMAGE_MAX_BYTES);
    if (!obj) throw new NotFoundException('Image not found.');
    if (!SPIN_IMAGE_MIMES.has(obj.contentType)) {
      obj.stream.destroy();
      throw new NotFoundException('Image not found.');
    }
    return obj;
  }

  // ── The write shell ─────────────────────────────────────────────────────────────────────────

  /** Locks the campaign FOR UPDATE with all its rules and gifts, runs `fn`, then returns the fresh detail. */
  private async edit(user: JwtPayload, campaignId: string, trustedVisitorIp: boolean, fn: (tx: Tx, l: SpinLockedRows, clientId: string) => Promise<void>) {
    const clientId = gifsyClientOf(user);
    await spinWrite(this.prisma, clientId, async (tx) => {
      const l = await lockSpinRows(tx, { clientId, campaignId, mode: 'UPDATE', rules: 'ALL', prizes: 'ALL' });
      await fn(tx, l, clientId);
    });
    return this.getCampaign(user, campaignId, trustedVisitorIp);
  }

  private async tierOf(tx: Tx, l: SpinLockedRows, tierId: string): Promise<{ tier: SpinTier; tiers: SpinTier[] }> {
    const tiers = await tx.spinTier.findMany({ where: { campaignId: l.campaign.id, clientId: l.campaign.clientId } });
    const tier = tiers.find((t) => t.id === tierId);
    if (!tier) throw new NotFoundException('Tier not found.');
    return { tier, tiers };
  }

  private assertNotStopped(l: SpinLockedRows): void {
    if (isCampaignStopped(l.campaign, l.now)) refuseAll(['This campaign has stopped. This can no longer be changed.']);
  }

  // ── Campaign ────────────────────────────────────────────────────────────────────────────────

  async createCampaign(user: JwtPayload, dto: CreateSpinCampaignDto, trustedVisitorIp: boolean) {
    const clientId = gifsyClientOf(user);
    const name = nameOf(dto.name, 'campaign');
    const code = normaliseCampaignCode(dto.code);
    if ('error' in code) refuseAll([`${code.error}.`]);
    const startAt = dateOf(dto.startAt ?? null);
    const endAt = dateOf(dto.endAt ?? null);
    const id = await this.codeTaken(code.code, () =>
      spinWrite(this.prisma, clientId, async (tx) => {
        const now = await readDbClock(tx);
        must(checkDatesEdit({ campaign: { status: 'DRAFT', startAt: null, endAt: null, closedAt: null }, newStartAt: startAt, newEndAt: endAt, now }));
        const c = await tx.spinCampaign.create({ data: { clientId, code: code.code, name, startAt, endAt, createdById: user.sub } });
        await recordChange(tx, user, c.id, { action: 'CAMPAIGN_CREATE', entityType: 'CAMPAIGN', entityId: c.id, after: { code: c.code, name, startAt, endAt } });
        return c.id;
      }),
    );
    return this.getCampaign(user, id, trustedVisitorIp);
  }

  private async codeTaken<T>(code: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`The campaign code "${code}" is already used by another wheel campaign of this brand.`);
      }
      throw e;
    }
  }

  async updateCampaign(user: JwtPayload, id: string, dto: UpdateSpinCampaignDto, trustedVisitorIp: boolean) {
    return this.codeTaken(dto.code ?? '', () =>
      this.edit(user, id, trustedVisitorIp, async (tx, l, clientId) => {
        const old = l.campaign;
        assertFresh(old.version, dto.version);
        const stopped = isCampaignStopped(old, l.now);
        const next: Record<string, unknown> = {};

        if (dto.name !== undefined) next.name = nameOf(dto.name, 'campaign');
        if (dto.code !== undefined) {
          const code = normaliseCampaignCode(dto.code);
          if ('error' in code) refuseAll([`${code.error}.`]);
          if (code.code !== old.code && old.status !== 'DRAFT') refuseAll(['The campaign code is part of the link outlets already have, so it can only be changed in a draft.']);
          next.code = code.code;
        }
        if (dto.colours !== undefined || dto.labels !== undefined) {
          // The image keys in `look` are only ever set by an image upload, so a private file can never be named here.
          next.look = {
            ...asRecord(old.look),
            ...(dto.colours !== undefined ? { colours: lookValues(cleanColours(dto.colours)) } : {}),
            ...(dto.labels !== undefined ? { labels: lookValues(cleanLabels(dto.labels)) } : {}),
          };
        }
        if (dto.templates !== undefined) {
          const sent = Object.entries(dto.templates).filter(([, v]) => v !== undefined) as Array<[string, string | null]>;
          next.templates = { ...asRecord(old.templates), ...Object.fromEntries(sent.map(([k, v]) => [k, textOrNull(v)])) };
        }
        if (dto.terms !== undefined) next.terms = textOrNull(dto.terms);
        if (dto.consentText !== undefined) next.consentText = textOrNull(dto.consentText);
        const other = diffOf(old, next);
        if (stopped && other && ('terms' in other.data || 'consentText' in other.data)) {
          refuseAll(['This campaign has stopped, so the terms and the PAN wording can no longer be changed.']);
        }

        const startAt = dto.startAt === undefined ? old.startAt : dateOf(dto.startAt);
        const endAt = dto.endAt === undefined ? old.endAt : dateOf(dto.endAt);
        const dates = diffOf(old, { startAt, endAt });
        if (dates) {
          const { shortens } = must(checkDatesEdit({ campaign: old, newStartAt: startAt, newEndAt: endAt, now: l.now }));
          if (shortens && old.status !== 'DRAFT' && dto.confirmShorten !== true) await this.askToStop(tx, l, 'confirmShorten');
        }
        if (!other && !dates) return;

        if (old.status !== 'DRAFT' && !stopped) await this.refuseNewGaps(tx, l, { ...old, ...other?.data, startAt, endAt } as SpinCampaign);
        await tx.spinCampaign.update({
          where: { id: old.id, clientId },
          data: { ...(other?.data as Prisma.SpinCampaignUpdateInput), ...(dates ? { startAt, endAt } : {}), version: { increment: 1 } },
        });
        const change = { entityType: 'CAMPAIGN' as const, entityId: old.id, reason: dto.reason };
        if (dates) await recordChange(tx, user, old.id, { ...change, action: 'CAMPAIGN_DATES', before: dates.before, after: dates.data });
        if (other) await recordChange(tx, user, old.id, { ...change, action: 'CAMPAIGN_EDIT', before: other.before, after: other.data });
      }),
    );
  }

  /** 409 with the number of winners who would lose their gift, and of those who could no longer send their details. */
  private async askToStop(tx: Tx, l: SpinLockedRows, confirm: 'confirm' | 'confirmShorten'): Promise<never> {
    const byTier = await countUnchosenByTier(tx, { clientId: l.campaign.clientId, campaignId: l.campaign.id, now: l.now });
    const n = sum([...byTier.values()]);
    const what = confirm === 'confirm' ? 'Closing is final: spinning, gift choice and claim details all stop at once.' : 'The campaign would end earlier.';
    const losers =
      n === 0
        ? 'No winner is waiting to choose a gift right now.'
        : `${n} winner(s) have not chosen a gift yet and would lose it${confirm === 'confirm' ? '' : ' unless they choose before the new end'}.`;
    const { clientId, id: campaignId } = l.campaign;
    const chosenNotSubmitted = await tx.spinWin.count({ where: { clientId, campaignId, claimStatus: { in: ['CHOSEN', 'SENT_BACK'] } } });
    const silent = chosenNotSubmitted
      ? ` ${chosenNotSubmitted} winner(s) chose a gift but still have to send or correct their details, and could not do that after ${confirm === 'confirm' ? 'closing' : 'the new end'}.`
      : '';
    needsConfirmation(`${what} ${losers}${silent}`, confirm, { unchosenWinners: n, chosenNotSubmitted });
  }

  /** A switched-on campaign may not lose something it needed to be switched on. */
  private async refuseNewGaps(tx: Tx, l: SpinLockedRows, after: SpinCampaign): Promise<void> {
    const { clientId, id: campaignId } = l.campaign;
    const tiers = await tx.spinTier.findMany({ where: { clientId, campaignId } });
    const listPairs = await this.listPairs(tx, clientId, campaignId);
    const gaps = (c: SpinCampaign) =>
      switchOnGaps({ campaign: { ...c, templates: asRecord(c.templates) }, tiers, prizes: l.prizes, rules: l.rules, listPairs, trustedVisitorIp: true, now: l.now });
    const had = new Set(gaps(l.campaign));
    const added = gaps(after).filter((g) => !had.has(g));
    if (added.length) refuseAll(['This campaign is already switched on, so this cannot be removed.', ...added]);
  }

  async setLookImage(user: JwtPayload, id: string, slot: SpinLookImageSlot, version: number, file: Express.Multer.File | undefined, trustedVisitorIp: boolean) {
    const key = await this.storeImage(user, id, slot, file);
    return this.edit(user, id, trustedVisitorIp, async (tx, l) => {
      assertFresh(l.campaign.version, version);
      const look = asRecord(l.campaign.look);
      const field = SPIN_LOOK_IMAGES[slot];
      await tx.spinCampaign.update({ where: { id }, data: { look: { ...look, [field]: key } as Prisma.InputJsonObject, version: { increment: 1 } } });
      await recordChange(tx, user, id, { action: 'CAMPAIGN_EDIT', entityType: 'CAMPAIGN', entityId: id, before: { [field]: look[field] ?? null }, after: { [field]: key } });
    });
  }

  /** Checks and stores the file BEFORE the transaction. A replaced or orphaned image is kept: claims keep a copy of its key. */
  private async storeImage(user: JwtPayload, campaignId: string, kind: string, file: Express.Multer.File | undefined): Promise<string> {
    const clientId = gifsyClientOf(user);
    const type = checkSpinImage(file);
    if (!(await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId }, select: { id: true } }))) throw new NotFoundException('Campaign not found.');
    const key = this.storage.generateKey(spinImageFolder(clientId, campaignId), `${kind}.${type.ext}`);
    await this.storage.uploadFile(file!.buffer, key, type.mime);
    return key;
  }

  // ── Switch on, pause, resume, close ─────────────────────────────────────────────────────────

  async switchCampaign(user: JwtPayload, id: string, action: Exclude<SpinCampaignAction, 'CLOSE'>, dto: SpinReasonDto, trustedVisitorIp: boolean) {
    return this.edit(user, id, trustedVisitorIp, async (tx, l, clientId) => {
      const c = l.campaign;
      assertFresh(c.version, dto.version);
      const allowed = checkCampaignAction(action, c, l.now);
      // Switching on a draft without a usable end date is refused by both checks: answer with the full list instead.
      const draftGoingLive = action === 'GO_LIVE' && c.status === 'DRAFT';
      if (!allowed.ok && !draftGoingLive) refuseAll(allowed.reasons);
      if (action !== 'PAUSE') {
        const gaps = switchOnGaps({
          campaign: { ...c, templates: asRecord(c.templates) },
          tiers: await tx.spinTier.findMany({ where: { clientId, campaignId: id }, orderBy: { sortOrder: 'asc' } }),
          prizes: l.prizes,
          rules: l.rules,
          listPairs: await this.listPairs(tx, clientId, id),
          unchosenByTier: await countUnchosenByTier(tx, { clientId, campaignId: id, now: l.now }),
          trustedVisitorIp,
          now: l.now,
        });
        if (gaps.length) refuseAll(gaps);
      }
      const { next } = must(allowed);
      const stamps = {
        GO_LIVE: { liveAt: l.now, liveById: user.sub },
        PAUSE: { pausedAt: l.now, pausedById: user.sub },
        RESUME: { pausedAt: null, pausedById: null },
      }[action];
      await tx.spinCampaign.update({ where: { id }, data: { status: next, ...stamps, version: { increment: 1 } } });
      const name = { GO_LIVE: 'CAMPAIGN_LIVE', PAUSE: 'CAMPAIGN_PAUSE', RESUME: 'CAMPAIGN_RESUME' } as const;
      await recordChange(tx, user, id, { action: name[action], entityType: 'CAMPAIGN', entityId: id, before: { status: c.status }, after: { status: next }, reason: dto.reason });
    });
  }

  async closeCampaign(user: JwtPayload, id: string, dto: CloseSpinCampaignDto, trustedVisitorIp: boolean) {
    let forfeited = 0;
    const detail = await this.edit(user, id, trustedVisitorIp, async (tx, l, clientId) => {
      const c = l.campaign;
      assertFresh(c.version, dto.version);
      const { next } = must(checkCampaignAction('CLOSE', c, l.now));
      if (dto.confirm !== true) await this.askToStop(tx, l, 'confirm');
      const reason = dto.reason?.trim();
      if (!reason) refuseAll(['Give a reason for closing the campaign.']);
      await tx.spinCampaign.update({
        where: { id },
        data: { status: next, closedAt: l.now, closedById: user.sub, closeReason: reason, version: { increment: 1 } },
      });
      // closedAt is set, so the shared expression now reads every unchosen win as FORFEITED. Store it, once.
      const lost = await tx.$queryRaw<{ id: string }[]>`
        UPDATE spin_wins w
           SET "claimStatus" = 'FORFEITED', "forfeitedAt" = clock_timestamp() AT TIME ZONE 'UTC', version = w.version + 1,
               "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
          FROM spin_campaigns c
         WHERE c.id = w."campaignId" AND w."clientId" = ${clientId} AND w."campaignId" = ${id}
           AND ${effectiveClaimStatusSql('w', 'c', l.now)} = 'FORFEITED' AND w."claimStatus" <> 'FORFEITED'
        RETURNING w.id`;
      forfeited = lost.length;
      await tx.spinCampaign.update({ where: { id }, data: { closedForfeited: forfeited } });
      await recordChange(tx, user, id, {
        action: 'CAMPAIGN_CLOSE',
        entityType: 'CAMPAIGN',
        entityId: id,
        before: { status: c.status },
        after: { status: next, forfeited, forfeitedWinIds: lost.map((w) => w.id) },
        reason,
      });
    });
    return { forfeited, chosenNotSubmitted: detail.runFacts.chosenNotSubmitted, ...detail };
  }

  // ── Tiers ───────────────────────────────────────────────────────────────────────────────────

  private assertTierNameFree(tiers: SpinTier[], name: string, exceptId?: string): void {
    if (tiers.some((t) => t.id !== exceptId && t.nameKey === textKeyOf(name))) refuseAll([`There is already a tier called "${name}".`]);
  }

  async createTier(user: JwtPayload, campaignId: string, dto: CreateSpinTierDto, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l, clientId) => {
      this.assertNotStopped(l);
      const name = nameOf(dto.name, 'tier');
      this.assertTierNameFree(await tx.spinTier.findMany({ where: { clientId, campaignId } }), name);
      const colours = lookValues(cleanColours(dto.colours ?? {}));
      const t = await tx.spinTier.create({ data: { clientId, campaignId, name, nameKey: textKeyOf(name), sortOrder: dto.sortOrder ?? 0, colours } });
      await recordChange(tx, user, campaignId, { action: 'TIER_CREATE', entityType: 'TIER', entityId: t.id, after: TIER_FIELDS(t) });
    });
  }

  async updateTier(user: JwtPayload, campaignId: string, tierId: string, dto: UpdateSpinTierDto, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l) => {
      const { tier, tiers } = await this.tierOf(tx, l, tierId);
      assertFresh(tier.version, dto.version);
      const name = dto.name === undefined ? undefined : nameOf(dto.name, 'tier');
      if (name !== undefined) this.assertTierNameFree(tiers, name, tierId);
      const colours = dto.colours === undefined ? undefined : lookValues(cleanColours(dto.colours));
      const d = diffOf(tier, { name, nameKey: name === undefined ? undefined : textKeyOf(name), sortOrder: dto.sortOrder, colours });
      if (!d) return;
      await tx.spinTier.update({ where: { id: tierId }, data: { ...(d.data as Prisma.SpinTierUpdateInput), version: { increment: 1 } } });
      await recordChange(tx, user, campaignId, { action: 'TIER_EDIT', entityType: 'TIER', entityId: tierId, before: d.before, after: d.data });
    });
  }

  /**
   * Only a tier nobody used, any time before the stop: no gifts, outlets, wins or plays. Its zone rules go with it.
   * An outlet that has spun keeps its tier, so "no outlets" also means "no plays".
   */
  async deleteTier(user: JwtPayload, campaignId: string, tierId: string, version: number, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l) => {
      this.assertNotStopped(l);
      const { tier } = await this.tierOf(tx, l, tierId);
      assertFresh(tier.version, version);
      const reasons: string[] = [];
      if (l.prizes.some((p) => p.tierId === tierId)) reasons.push('This tier has gifts, and gifts are never deleted. Rename the tier instead.');
      if (await tx.spinEntry.count({ where: { campaignId, tierId } })) reasons.push('This tier has outlets in the list.');
      if (await tx.spinWin.count({ where: { campaignId, tierId } })) reasons.push('Outlets have won in this tier.');
      if (reasons.length) refuseAll(reasons);
      await tx.spinTier.delete({ where: { id: tierId } });
      const rules = l.rules.filter((r) => r.tierId === tierId).map(RULE_FIELDS);
      await recordChange(tx, user, campaignId, { action: 'TIER_EDIT', entityType: 'TIER', entityId: tierId, before: { ...TIER_FIELDS(tier), rules }, after: { deleted: true } });
    });
  }

  // ── Win chance + cap per tier + zone ────────────────────────────────────────────────────────

  private checkRuleChance(bp: number, accepted: boolean | undefined): void {
    const { warnings } = must(checkChance(bp));
    if (warnings.length && accepted !== true) needsConfirmation(warnings.join(' '), 'acceptFullChance');
  }

  private checkRuleCap(l: SpinLockedRows, tierId: string, newCap: number, rule: SpinRule | null): void {
    const ofTier = l.rules.filter((r) => r.tierId === tierId && r.id !== rule?.id);
    must(
      checkCapEdit({
        campaign: l.campaign,
        now: l.now,
        currentCap: rule?.cap ?? null,
        newCap,
        winners: rule?.winners ?? 0,
        otherCaps: sum(ofTier.map((r) => r.cap)),
        prizes: l.prizes.filter((p) => p.tierId === tierId),
      }),
    );
  }

  async createRule(user: JwtPayload, campaignId: string, tierId: string, dto: CreateSpinRuleDto, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l, clientId) => {
      this.assertNotStopped(l);
      const { tier } = await this.tierOf(tx, l, tierId);
      const zoneName = nameOf(dto.zoneName, 'zone');
      const zoneKey = textKeyOf(zoneName);
      if (l.rules.some((r) => r.tierId === tierId && r.zoneKey === zoneKey)) refuseAll([`Tier "${tier.name}" already has a win chance and winner limit for zone "${zoneName}".`]);
      this.checkRuleCap(l, tierId, dto.cap, null);
      this.checkRuleChance(dto.winChanceBp, dto.acceptFullChance);
      const r = await tx.spinRule.create({ data: { clientId, campaignId, tierId, zoneName, zoneKey, winChanceBp: dto.winChanceBp, cap: dto.cap } });
      await recordChange(tx, user, campaignId, { action: 'RULE_CREATE', entityType: 'RULE', entityId: r.id, after: RULE_FIELDS(r) });
    });
  }

  async updateRule(user: JwtPayload, campaignId: string, ruleId: string, dto: UpdateSpinRuleDto, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l) => {
      const rule = l.rules.find((r) => r.id === ruleId);
      if (!rule) throw new NotFoundException('Win chance and winner limit not found.');
      assertFresh(rule.version, dto.version);
      const zoneName = dto.zoneName === undefined ? undefined : nameOf(dto.zoneName, 'zone');
      const zoneKey = zoneName === undefined ? undefined : textKeyOf(zoneName);
      const d = diffOf(rule, { zoneName, zoneKey, winChanceBp: dto.winChanceBp, cap: dto.cap });
      if (!d) return;
      if (d.data.zoneKey !== undefined) {
        if (l.rules.some((r) => r.tierId === rule.tierId && r.zoneKey === zoneKey)) refuseAll([`This tier already has a win chance and winner limit for zone "${zoneName}".`]);
        const used = rule.winners > 0 || (await tx.spinEntry.count({ where: { campaignId, tierId: rule.tierId, zoneKey: rule.zoneKey } })) > 0;
        if (used) refuseAll([`Outlets are listed in zone "${rule.zoneName}", so it cannot be renamed. Add the other zone instead.`]);
      }
      if (d.data.cap !== undefined) this.checkRuleCap(l, rule.tierId, dto.cap!, rule);
      if (d.data.winChanceBp !== undefined) this.checkRuleChance(dto.winChanceBp!, dto.acceptFullChance);
      await tx.spinRule.update({ where: { id: ruleId }, data: { ...(d.data as Prisma.SpinRuleUpdateInput), version: { increment: 1 } } });
      await recordChange(tx, user, campaignId, { action: 'RULE_EDIT', entityType: 'RULE', entityId: ruleId, before: d.before, after: d.data });
    });
  }

  // ── Gifts ───────────────────────────────────────────────────────────────────────────────────

  private prizeOf(l: SpinLockedRows, prizeId: string, version: number): SpinPrize {
    const p = l.prizes.find((x) => x.id === prizeId);
    if (!p) throw new NotFoundException('Gift not found.');
    assertFresh(p.version, version);
    return p;
  }

  /** The tier numbers the stock and retire rules need. */
  private async tierNumbers(tx: Tx, l: SpinLockedRows, tierId: string) {
    const { clientId, id: campaignId } = l.campaign;
    return {
      campaign: l.campaign,
      now: l.now,
      prizes: l.prizes.filter((p) => p.tierId === tierId),
      tierCaps: sum(l.rules.filter((r) => r.tierId === tierId).map((r) => r.cap)),
      unchosen: (await countUnchosenByTier(tx, { clientId, campaignId, tierId, now: l.now })).get(tierId) ?? 0,
    };
  }

  /** Also stops a double click from adding the same gift twice. */
  private assertPrizeNameFree(l: SpinLockedRows, tierId: string, name: string, exceptId?: string): void {
    const taken = l.prizes.some((p) => p.tierId === tierId && p.id !== exceptId && p.retiredAt == null && textKeyOf(p.name) === textKeyOf(name));
    if (taken) refuseAll([`This tier already has a gift called "${name}".`]);
  }

  async createPrize(user: JwtPayload, campaignId: string, tierId: string, dto: CreateSpinPrizeDto, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l, clientId) => {
      this.assertNotStopped(l);
      await this.tierOf(tx, l, tierId);
      const name = nameOf(dto.name, 'gift');
      this.assertPrizeNameFree(l, tierId, name);
      const p = await tx.spinPrize.create({
        data: { clientId, campaignId, tierId, name, description: textOrNull(dto.description ?? null), valuePaise: BigInt(dto.valuePaise), stock: dto.stock, sortOrder: dto.sortOrder ?? 0 },
      });
      await recordChange(tx, user, campaignId, { action: 'PRIZE_CREATE', entityType: 'PRIZE', entityId: p.id, after: PRIZE_FIELDS(p) });
    });
  }

  async updatePrize(user: JwtPayload, campaignId: string, prizeId: string, dto: UpdateSpinPrizeDto, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l) => {
      const p = this.prizeOf(l, prizeId, dto.version);
      // The stock of a retired gift may change: up to send a lost gift again, down after a typing mistake.
      const onlyStock = dto.stock !== undefined && [dto.name, dto.description, dto.valuePaise, dto.sortOrder].every((v) => v === undefined);
      if (p.retiredAt && !onlyStock) refuseAll(['This gift is retired. Only its number of units can still be changed.']);
      const name = dto.name === undefined ? undefined : nameOf(dto.name, 'gift');
      if (name !== undefined) this.assertPrizeNameFree(l, p.tierId, name, prizeId);
      const d = diffOf(p, {
        name,
        description: dto.description === undefined ? undefined : textOrNull(dto.description),
        valuePaise: dto.valuePaise === undefined ? undefined : BigInt(dto.valuePaise),
        stock: dto.stock,
        sortOrder: dto.sortOrder,
      });
      if (!d) return;
      if (d.data.stock !== undefined) must(checkStockEdit({ ...(await this.tierNumbers(tx, l, p.tierId)), prizeId, newStock: dto.stock! }));
      await tx.spinPrize.update({ where: { id: prizeId }, data: { ...(d.data as Prisma.SpinPrizeUpdateInput), version: { increment: 1 } } });
      await recordChange(tx, user, campaignId, { action: 'PRIZE_EDIT', entityType: 'PRIZE', entityId: prizeId, before: d.before, after: d.data, reason: dto.reason });
    });
  }

  async retirePrize(user: JwtPayload, campaignId: string, prizeId: string, dto: SpinReasonDto, trustedVisitorIp: boolean) {
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l) => {
      const p = this.prizeOf(l, prizeId, dto.version);
      must(checkRetireGift({ ...(await this.tierNumbers(tx, l, p.tierId)), prizeId }));
      await tx.spinPrize.update({ where: { id: prizeId }, data: { retiredAt: l.now, retiredById: user.sub, version: { increment: 1 } } });
      await recordChange(tx, user, campaignId, { action: 'PRIZE_RETIRE', entityType: 'PRIZE', entityId: prizeId, before: PRIZE_FIELDS(p), after: { retiredAt: l.now }, reason: dto.reason });
    });
  }

  async setPrizeImage(user: JwtPayload, campaignId: string, prizeId: string, version: number, file: Express.Multer.File | undefined, trustedVisitorIp: boolean) {
    const key = await this.storeImage(user, campaignId, 'gift', file);
    return this.edit(user, campaignId, trustedVisitorIp, async (tx, l) => {
      const p = this.prizeOf(l, prizeId, version);
      if (p.retiredAt) refuseAll(['This gift is retired and can no longer be changed.']);
      await tx.spinPrize.update({ where: { id: prizeId }, data: { imageKey: key, version: { increment: 1 } } });
      await recordChange(tx, user, campaignId, { action: 'PRIZE_EDIT', entityType: 'PRIZE', entityId: prizeId, before: { imageKey: p.imageKey }, after: { imageKey: key } });
    });
  }
}
