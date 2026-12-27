/**
 * Spin-the-Wheel — the outlet list on screen, and the actions on one outlet: edit, spins, change mobile, link to outlet.
 * Each action locks the campaign FOR UPDATE and then the entry, so it cannot interleave with an upload or a spin.
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, SpinEntry } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import {
  checkChance,
  checkSpinsEdit,
  checkTierZoneEdit,
  effectiveClaimStatus,
  entryMobile,
  isCampaignStopped,
  lockSpinRows,
  mobileOutletKey,
  normaliseSpinMobile,
  readDbClock,
  SPIN_OUTLET_LINKS,
  textKeyOf,
  type SpinChangeAction,
  type SpinLockedRows,
} from '../core';
import { assertFresh, diffOf, gifsyClientOf, must, needsConfirmation, recordChange, refuseAll, spinWrite, type Tx } from '../setup/spin-write';
import type { SpinEntryLinkDto, SpinEntryListQueryDto, SpinEntryMobileDto, SpinEntrySpinsDto, UpdateSpinEntryDto } from './dto/spin-list.dto';
import { knownMobiles } from './known-mobile';
import { currentMobileFilter, mobileDigits } from './mobile-search';
import { loadEmployees, loadEntries, loadOutlets, loadStaffMobiles, outletIdsByCode, outletIdsByMobile, unlinkedCodes } from './spin-list.context';
import { findEmployee, noGiftText, ROW_WARNING_TEXT, type ListedEntry } from './spin-list.evaluate';
import { cleanText, outletIdKey, parseCases } from './spin-list.parse';

const ITEM_INCLUDE = {
  tier: { select: { name: true } },
  outlet: { select: { ...SPIN_OUTLET_LINKS, outletCode: true, name: true, isActive: true } },
  salesUser: { select: { employeeCode: true, isActive: true, deletedAt: true, user: { select: { name: true } } } },
  win: { select: { id: true, claimStatus: true, prizeName: true } },
  campaign: { select: { status: true, endAt: true, closedAt: true } },
} as const satisfies Prisma.SpinEntryInclude;

type Item = Prisma.SpinEntryGetPayload<{ include: typeof ITEM_INCLUDE }>;

function itemView(e: Item, now: Date) {
  const outlet = e.outlet && !e.outlet.deletedAt ? e.outlet : null;
  const current = entryMobile(e);
  return {
    id: e.id,
    outletCode: e.outletCode,
    name: e.name,
    /** The mobile that receives the OTP now; empty when nobody can sign in (see `mobileProblem`). */
    mobile: current.state === 'BLOCKED' ? '' : current.mobile,
    /** Why nobody can sign in for this outlet now, or null. For staff. */
    mobileProblem: current.state === 'BLOCKED' ? current.reason : null,
    uploadedMobile: e.mobile,
    linkedOutlet: outlet ? { id: outlet.id, outletCode: outlet.outletCode, name: outlet.name, isActive: outlet.isActive } : null,
    tierId: e.tierId,
    tierName: e.tier.name,
    zoneName: e.zoneName,
    state: e.state,
    email: e.email,
    casesPurchased: e.casesPurchased == null ? null : Number(e.casesPurchased),
    spinsTotal: e.spinsTotal,
    spinsUsed: e.spinsUsed,
    winChanceBp: e.winChanceBp,
    employeeCode: e.employeeCode,
    employeeName: e.salesUser?.user.name ?? null,
    employeeActive: e.salesUser ? e.salesUser.isActive && !e.salesUser.deletedAt : null,
    win: e.win ? { id: e.win.id, claimStatus: effectiveClaimStatus(e.win.claimStatus, e.campaign, now), prizeName: e.win.prizeName } : null,
    staffMobileAccepted: e.staffMobileAcceptedAt != null,
    version: e.version,
  };
}

const usesIt = (e: ListedEntry, mobile: string) =>
  e.currentMobile && e.currentMobile !== mobile ? `"${e.name}" in this list has this mobile in Loyaltybase.` : `"${e.name}" in this list already uses this mobile.`;
const hadIt = (e: ListedEntry) => `"${e.name}" in this list had this mobile earlier. Make sure this is not the same outlet twice.`;
const STOPPED = 'This campaign has stopped. This can no longer be changed.';

@Injectable()
export class SpinListService {
  constructor(private readonly prisma: PrismaService) {}

  async list(user: JwtPayload, campaignId: string, q: SpinEntryListQueryDto) {
    const clientId = gifsyClientOf(user);
    if (!(await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId }, select: { id: true } }))) throw new NotFoundException('Campaign not found.');
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;
    const text = q.q?.trim();
    const like = { contains: text, mode: 'insensitive' as const };
    const digits = mobileDigits(text);
    const byMobile = digits ? [{ mobile: { contains: digits } }, ...(await currentMobileFilter(this.prisma, { clientId, campaignId, digits }))] : [];
    const where: Prisma.SpinEntryWhereInput = {
      clientId,
      campaignId,
      ...(q.tierId ? { tierId: q.tierId } : {}),
      ...(q.zone ? { zoneKey: textKeyOf(q.zone) } : {}),
      ...(q.linked ? { outletId: q.linked === 'true' ? { not: null } : null } : {}),
      ...(q.won ? { win: q.won === 'true' ? { isNot: null } : { is: null } } : {}),
      ...(text
        ? {
            OR: [
              { name: like },
              { outletCode: like },
              ...byMobile,
            ],
          }
        : {}),
    };
    const [total, rows, now] = await Promise.all([
      this.prisma.spinEntry.count({ where }),
      this.prisma.spinEntry.findMany({ where, include: ITEM_INCLUDE, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
      readDbClock(this.prisma),
    ]);
    return { items: rows.map((r) => itemView(r, now)), total, page, pageSize };
  }

  // ── Actions on one outlet ───────────────────────────────────────────────────────────────────

  private async edit(
    user: JwtPayload,
    campaignId: string,
    entryId: string,
    version: number,
    action: SpinChangeAction,
    reason: string | null | undefined,
    fn: (tx: Tx, l: SpinLockedRows & { entry: SpinEntry }, stopped: boolean) => Promise<Record<string, unknown>>,
  ) {
    const clientId = gifsyClientOf(user);
    await spinWrite(this.prisma, clientId, async (tx) => {
      const l = await lockSpinRows(tx, { clientId, campaignId, mode: 'UPDATE', entryId, rules: 'ALL' });
      const entry = l.entry!;
      assertFresh(entry.version, version);
      const d = diffOf(entry, await fn(tx, { ...l, entry }, isCampaignStopped(l.campaign, l.now)));
      if (!d) return;
      await tx.spinEntry.update({ where: { id: entryId }, data: { ...(d.data as Prisma.SpinEntryUncheckedUpdateInput), version: { increment: 1 } } });
      await recordChange(tx, user, campaignId, { action, entityType: 'ENTRY', entityId: entryId, before: d.before, after: d.data, reason });
    });
    const e = await this.prisma.spinEntry.findFirst({ where: { id: entryId, clientId, campaignId }, include: ITEM_INCLUDE });
    if (!e) throw new NotFoundException('Outlet not found in this campaign.');
    return itemView(e, await readDbClock(this.prisma));
  }

  async update(user: JwtPayload, campaignId: string, entryId: string, dto: UpdateSpinEntryDto) {
    let notes: string[] = [];
    const item = await this.edit(user, campaignId, entryId, dto.version, 'ENTRY_EDIT', dto.reason, async (tx, l, stopped) => {
      const { entry } = l;
      notes = [];
      const next: Record<string, unknown> = {};
      const reasons: string[] = [];
      if (dto.name !== undefined) {
        next.name = cleanText(dto.name);
        if (!next.name) reasons.push('Enter the outlet name.');
      }
      if (dto.state !== undefined) next.state = cleanText(dto.state) || null;
      if (dto.email !== undefined) next.email = dto.email;
      if (dto.casesPurchased !== undefined) {
        const cases = dto.casesPurchased == null ? null : parseCases(dto.casesPurchased);
        if (dto.casesPurchased != null && cases == null) reasons.push('Cases purchased must be a number, 0 or more, with at most 2 decimals.');
        // Same number, different spelling ("5" and "5.00") is no change.
        else if (cases !== (entry.casesPurchased?.toFixed(2) ?? null)) next.casesPurchased = cases;
      }
      if (dto.employeeCode !== undefined) {
        const code = cleanText(dto.employeeCode);
        if (!code) Object.assign(next, { employeeCode: null, salesUserId: null });
        else {
          const r = findEmployee((await loadEmployees(tx, entry.clientId)).filter((e) => textKeyOf(e.code) === textKeyOf(code)), code);
          if ('error' in r) reasons.push(r.error);
          else Object.assign(next, { employeeCode: r.employee.code, salesUserId: r.employee.id });
        }
      }

      const zoneName = dto.zoneName === undefined ? entry.zoneName : cleanText(dto.zoneName);
      const pair = { tierId: dto.tierId ?? entry.tierId, zoneKey: textKeyOf(zoneName) };
      const moved = pair.tierId !== entry.tierId || pair.zoneKey !== entry.zoneKey;
      const newChance = dto.winChanceBp !== undefined && dto.winChanceBp !== entry.winChanceBp;
      if (stopped && (moved || newChance)) reasons.push('This campaign has stopped, so the tier, zone and win chance can no longer be changed.');
      else {
        if (moved) {
          const frozen = checkTierZoneEdit({ spinsUsed: entry.spinsUsed, current: entry, next: pair });
          const rule = l.rules.find((r) => r.tierId === pair.tierId && r.zoneKey === pair.zoneKey);
          if (!frozen.ok) reasons.push(...frozen.reasons);
          if (!rule) reasons.push(`This tier has no win chance and winner limit for zone "${zoneName}" yet. Set them first.`);
          else Object.assign(next, { ...pair, zoneName: rule.zoneName });
          if (rule && pair.tierId !== entry.tierId) {
            const tier = await tx.spinTier.findUnique({ where: { id: pair.tierId }, select: { name: true, prizes: { where: { retiredAt: null, stock: { gt: 0 } }, select: { id: true }, take: 1 } } });
            if (tier && tier.prizes.length === 0) notes.push(noGiftText(tier.name));
          }
        }
        if (newChance) {
          next.winChanceBp = dto.winChanceBp;
          const chance = dto.winChanceBp == null ? null : checkChance(dto.winChanceBp);
          if (chance && !chance.ok) reasons.push(...chance.reasons);
          else if (chance?.warnings.length && !reasons.length && dto.acceptFullChance !== true) needsConfirmation(chance.warnings.join(' '), 'acceptFullChance');
        }
      }
      if (reasons.length) refuseAll(reasons);
      return next;
    });
    return { ...item, notes };
  }

  async spins(user: JwtPayload, campaignId: string, entryId: string, dto: SpinEntrySpinsDto) {
    return this.edit(user, campaignId, entryId, dto.version, 'ENTRY_SPINS', dto.reason, async (_tx, l) => {
      const { spinsTotal, spinsUsed } = l.entry;
      return { spinsTotal: must(checkSpinsEdit({ campaign: l.campaign, now: l.now, mode: dto.mode, n: dto.n, spinsTotal, spinsUsed, hasWon: l.win != null })).spinsTotal };
    });
  }

  /** The new mobile as a staff-number warning, or the acceptance to store. */
  private async staffFields(tx: Tx, user: JwtPayload, l: SpinLockedRows, mobile: string): Promise<{ warning: string | null; fields: Record<string, unknown> }> {
    const staff = (await loadStaffMobiles(tx, l.campaign.clientId)).has(mobile);
    return { warning: staff ? ROW_WARNING_TEXT.STAFF_MOBILE : null, fields: { staffMobileAcceptedAt: staff ? l.now : null, staffMobileAcceptedBy: staff ? user.sub : null } };
  }

  /**
   * Who else is known by one of these mobiles? The same check as the upload's. Outlets that EACH have their own registered ID
   * may share a phone; an outlet without an ID never shares one.
   */
  private async sharing(tx: Tx, entry: SpinEntry, mobiles: readonly string[], ownRegisteredId: boolean) {
    const { clientId, campaignId } = entry;
    const entries = await loadEntries(tx, clientId, campaignId);
    const ids = [...(await outletIdsByMobile(tx, clientId, mobiles)), ...(await outletIdsByCode(tx, clientId, unlinkedCodes(entries)))];
    // All entries, so that this outlet's own registered outlet does not count as another one.
    const known = knownMobiles(entries, await loadOutlets(tx, clientId, ids));
    const other = (e: ListedEntry) => e.id !== entry.id && !(ownRegisteredId && known.hasRegisteredId(e));
    return (mobile: string) => {
      const h = known.holdersOf(mobile);
      return { now: h.now.filter(other), earlier: h.earlier.filter(other), outlets: h.outlets };
    };
  }

  async changeMobile(user: JwtPayload, campaignId: string, entryId: string, dto: SpinEntryMobileDto) {
    return this.edit(user, campaignId, entryId, dto.version, 'ENTRY_MOBILE', dto.reason, async (tx, l, stopped) => {
      const { entry } = l;
      const { clientId } = entry;
      if (!dto.reason.trim()) refuseAll(['Give a reason for changing the mobile.']);
      if (stopped) refuseAll([STOPPED]);
      // Only a linked outlet for which Loyaltybase holds NO number uses the uploaded mobile.
      const outlet = entry.outletId ? await tx.outlet.findFirst({ where: { id: entry.outletId }, select: SPIN_OUTLET_LINKS }) : null;
      const current = entryMobile({ ...entry, outlet });
      if (current.state === 'HELD') refuseAll(['This outlet is linked to Loyaltybase, so its mobile is the one registered there. Change it in Loyaltybase.']);
      if (current.state === 'BLOCKED' && entry.outletId) refuseAll([`${current.reason} A new mobile here would not be used. Correct it in Loyaltybase.`]);
      const m = normaliseSpinMobile(dto.mobile);
      if ('error' in m) refuseAll([`${m.error}.`]);
      const { mobile } = m;
      if (mobile === entry.mobile) return {};

      const s = (await this.sharing(tx, entry, [mobile], entry.outletId != null))(mobile);
      const noId = entry.outletCode == null;
      const barred = s.now.find((e) => noId || e.outletCode == null);
      if (barred) refuseAll([`${usesIt(barred, mobile)} Outlets can share a mobile only when each has its own outlet ID.`]);
      const registered = s.outlets.map((o) => o.code).slice(0, 5).join(', ');
      if (noId && registered) refuseAll([`This mobile belongs to registered outlet ${registered}. Use "Link to outlet" instead.`]);
      const warnings = [
        ...s.now.map((e) => `${usesIt(e, mobile)} Continue only if these are really two outlets.`),
        ...(registered && !entry.outletId ? [`This mobile belongs to registered outlet ${registered}. If it is the same outlet, use "Link to outlet" instead.`] : []),
        ...s.earlier.map(hadIt),
      ];
      const staff = await this.staffFields(tx, user, l, mobile);
      if (staff.warning) warnings.push(staff.warning);
      if (warnings.length && dto.accept !== true) needsConfirmation(warnings.join(' '), 'accept', { warnings });
      return { mobile, ...(noId ? { outletKey: mobileOutletKey(mobile) } : {}), ...staff.fields };
    });
  }

  async link(user: JwtPayload, campaignId: string, entryId: string, dto: SpinEntryLinkDto) {
    return this.edit(user, campaignId, entryId, dto.version, 'ENTRY_LINK', dto.reason, async (tx, l, stopped) => {
      const { entry } = l;
      const { clientId } = entry;
      if (!dto.reason.trim()) refuseAll(['Give a reason for linking.']);
      if (stopped) refuseAll([STOPPED]);
      if (entry.outletId) refuseAll(['This outlet is already linked to a registered outlet.']);
      const matches = await loadOutlets(tx, clientId, await outletIdsByCode(tx, clientId, [dto.outletCode]));
      if (matches.length === 0) refuseAll([`There is no registered outlet with ID "${cleanText(dto.outletCode)}".`]);
      if (matches.length > 1) refuseAll([`${matches.length} registered outlets have this ID, differing only in capital letters or spaces. Correct that in Loyaltybase first.`]);
      const [outlet] = matches;
      if (outlet.blocked) refuseAll([`${outlet.blocked} Correct it in Loyaltybase before linking.`]);
      const outletKey = outletIdKey(outlet.code);
      const taken = await tx.spinEntry.findFirst({ where: { clientId, campaignId, id: { not: entryId }, OR: [{ outletId: outlet.id }, { outletKey }] }, select: { name: true } });
      if (taken) refuseAll([`This registered outlet already has an entry in the list ("${taken.name}").`]);

      const mobile = outlet.mobile ?? entry.mobile;
      const signsIn = outlet.mobile ? `whose current mobile in Loyaltybase is ${outlet.mobile}` : `which has no mobile in Loyaltybase, so ${entry.mobile} stays in use`;
      // Always asked: nothing can undo a link.
      const warnings = [`"${entry.name}" will be linked to registered outlet "${outlet.name}" (ID ${outlet.code}), ${signsIn}. A link cannot be removed.`];
      let staffFields: Record<string, unknown> = {};
      const sharing = await this.sharing(tx, entry, [mobile, ...outlet.knownMobiles], true);
      const s = sharing(mobile);
      for (const m of outlet.knownMobiles) {
        if (m === mobile) continue;
        const also = sharing(m);
        warnings.push(...[...also.now, ...also.earlier].map((e) => `"${e.name}" in this list has the mobile ${m}, which is also registered for this outlet. Make sure this is not the same outlet twice.`));
      }
      if (mobile === entry.mobile) {
        // They shared it before, after someone said they are two outlets. Linking changes nothing about that, but say it again.
        warnings.push(...s.now.map((e) => `${usesIt(e, mobile)} Continue only if these are really two outlets.`));
      } else {
        if (s.now.length) refuseAll([`"${s.now[0].name}" in this list already uses the registered mobile ${mobile}. Two outlets can share a mobile only when each has its own registered outlet ID.`]);
        warnings.push(...s.earlier.map(hadIt));
        warnings.push(`The registered mobile ${mobile} will be used instead of ${entry.mobile}.`);
        const staff = await this.staffFields(tx, user, l, mobile);
        if (staff.warning) warnings.push(staff.warning);
        staffFields = staff.fields;
      }
      if (entry.outletCode && outletIdKey(entry.outletCode) !== outletKey) warnings.push(`The outlet ID changes from ${entry.outletCode} to ${outlet.code}.`);
      if (!outlet.isActive) warnings.push('The registered outlet is not active in Loyaltybase.');
      if (dto.accept !== true) needsConfirmation(warnings.join(' '), 'accept', { warnings });
      return { outletKey, outletCode: outlet.code, outletId: outlet.id, partnerId: outlet.partnerId, mobile, ...staffFields };
    });
  }
}
