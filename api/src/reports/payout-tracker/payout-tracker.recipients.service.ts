import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { isGifsyOperator } from '../../common/tenant-scope';
import { GifsyRoleService } from '../../common/rbac/gifsy-role.service';
import { GifsyTenantGrantService } from '../../common/rbac/gifsy-tenant-grant.service';
import type { Permission } from '../../common/rbac/permissions';
import { REPORTS_CLIENT_ID } from '../../common/report-recipients';
import {
  checkTrackerRecipients,
  DEFAULT_DAYS,
  DEFAULT_SEND_TIME_IST,
  MAX_TOTAL_RECIPIENTS,
  parsePayoutTrackerConfig,
  PAYOUT_TRACKER_SETTING_KEY,
  type TrackerRecipientCheck,
} from './payout-tracker.config';

/** AuditLog.entityType for every change made through the console editor (entityId = client slug). */
export const PAYOUT_TRACKER_RECIPIENTS_AUDIT = 'PAYOUT_TRACKER_RECIPIENTS';

/** Read permission (also what the Gifsy client page itself needs) / write permission. */
export const PAYOUT_TRACKER_READ_PERMISSION: Permission = 'tenancy:read';
export const PAYOUT_TRACKER_WRITE_PERMISSION: Permission = 'tenancy:write';

export const NOT_SET_UP_MESSAGE = "The daily email isn't set up for this client — ask the Gifsy tech team";
export const STALE_MESSAGE = 'Someone changed this list — reload';

export interface PayoutTrackerRecipientsView {
  slug: string;
  /** false ⇒ there is no payoutTracker row for this client ("Not set up"); every other field is then empty. */
  configured: boolean;
  enabled: boolean;
  recipients: string[];
  cc: string[];
  sendTimeIst: string;
  days: number[];
  sendOnHolidays: boolean;
  /** Why the scheduled send would refuse this row (null when valid / off). Shown to the operator, never hidden. */
  parseError: string | null;
  /** The row's updatedAt (ISO) — send it back on PUT as expectedUpdatedAt (optimistic concurrency). */
  updatedAt: string | null;
  /** May THIS caller save changes (tenancy:write)? The API enforces it regardless. */
  canEdit: boolean;
  maxTotalRecipients: number;
  lastChange: { byName: string; at: Date } | null;
}

export interface RecipientListDiff {
  to: string[];
  cc: string[];
}

export interface PayoutTrackerRecipientsSaveResult extends PayoutTrackerRecipientsView {
  changed: boolean;
  added: RecipientListDiff;
  removed: RecipientListDiff;
  /** Same-list duplicates collapsed on save (shown to the operator — never silently dropped). */
  duplicatesRemoved: string[];
  /** CC entries dropped because they are already in To. */
  ccAlsoInTo: string[];
}

export interface UpdatePayoutTrackerRecipientsInput {
  recipients: string[];
  cc: string[];
  expectedUpdatedAt: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Best-effort, display-only list from a stored value: trimmed + lower-cased + deduped, invalid entries KEPT so the
 *  operator can see (and remove) them. */
function displayList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const e = (typeof item === 'string' ? item : String(item)).trim().toLowerCase();
    if (e && !out.includes(e)) out.push(e);
  }
  return out;
}

const minus = (a: string[], b: string[]) => {
  const s = new Set(b);
  return a.filter((x) => !s.has(x));
};

/**
 * Gifsy console → client page → "Daily payout-tracker email" (the per-tenant tracker's To / CC lists).
 *
 * Edits ONLY `recipients` + `cc` of the existing ProgramSetting(clientId, 'payoutTracker') row. `enabled`,
 * `sendTimeIst`, `days`, `sendOnHolidays` are never written here (read-only in the console; set by the Gifsy tech
 * team). No row ⇒ refused (this screen never creates one — a new tenant's tracker is a deliberate tech setup).
 *
 * Access (mirrors the Fund console section): a Gifsy operator only — GIFSY_ADMIN, or GIFSY_STAFF whose GifsyRole holds
 * the permission AND who holds a tenant grant for this client. CLIENT_ADMIN / every other role → 403.
 * Validation reuses checkTrackerRecipients — the SAME rules the scheduled sender applies.
 * Optimistic concurrency: the caller sends the updatedAt it loaded; the write is conditional on it (409 otherwise).
 * Every change is audit-logged (before/after counts + added/removed addresses + the full prior lists).
 */
@Injectable()
export class PayoutTrackerRecipientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gifsyRoles: GifsyRoleService,
    private readonly grants: GifsyTenantGrantService,
  ) {}

  private async hasPermission(user: JwtPayload, perm: Permission): Promise<boolean> {
    if (user.role === 'GIFSY_ADMIN') return true;
    if (user.role === 'GIFSY_STAFF') return (await this.gifsyRoles.getPermissions(user.gifsyRoleId)).has(perm);
    return false;
  }

  /** The console target: operator + permission + (staff) tenant grant + the client exists. */
  private async consoleClient(user: JwtPayload, slug: string, write: boolean): Promise<string> {
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden');
    const perm = write ? PAYOUT_TRACKER_WRITE_PERMISSION : PAYOUT_TRACKER_READ_PERMISSION;
    if (!(await this.hasPermission(user, perm))) throw new ForbiddenException(`Forbidden: missing permission ${perm}`);
    if (user.role === 'GIFSY_STAFF' && !(await this.grants.hasGrantUncached(user.sub, slug))) {
      throw new ForbiddenException('You do not have access to this client.');
    }
    const c = await this.prisma.client.findUnique({ where: { id: slug }, select: { id: true } });
    if (!c || slug === REPORTS_CLIENT_ID) throw new NotFoundException(`Client "${slug}" not found.`);
    return slug;
  }

  private row(slug: string) {
    return this.prisma.programSetting.findUnique({
      where: { clientId_settingKey: { clientId: slug, settingKey: PAYOUT_TRACKER_SETTING_KEY } },
      select: { id: true, settingValue: true, updatedAt: true },
    });
  }

  private async view(user: JwtPayload, slug: string): Promise<PayoutTrackerRecipientsView> {
    const [row, last, canEdit] = await Promise.all([
      this.row(slug),
      this.prisma.auditLog.findFirst({
        where: { entityType: PAYOUT_TRACKER_RECIPIENTS_AUDIT, entityId: slug },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, actor: { select: { name: true } } },
      }),
      this.hasPermission(user, PAYOUT_TRACKER_WRITE_PERMISSION),
    ]);
    const lastChange = last ? { byName: last.actor?.name ?? 'Unknown', at: last.createdAt } : null;
    const base = { slug, canEdit, maxTotalRecipients: MAX_TOTAL_RECIPIENTS, lastChange };
    if (!row) {
      return {
        ...base, configured: false, enabled: false, recipients: [], cc: [],
        sendTimeIst: DEFAULT_SEND_TIME_IST, days: [...DEFAULT_DAYS], sendOnHolidays: true,
        parseError: null, updatedAt: null,
      };
    }
    const updatedAt = row.updatedAt.toISOString();
    const value = row.settingValue;
    if (!isPlainObject(value)) {
      return {
        ...base, configured: true, enabled: false, recipients: [], cc: [],
        sendTimeIst: DEFAULT_SEND_TIME_IST, days: [...DEFAULT_DAYS], sendOnHolidays: true,
        parseError: 'The stored setting is not an object — ask the Gifsy tech team to fix it.', updatedAt,
      };
    }
    const parsed = parsePayoutTrackerConfig(value);
    if (parsed.kind === 'on') {
      const c = parsed.config;
      return {
        ...base, configured: true, enabled: true, recipients: c.recipients, cc: c.cc,
        sendTimeIst: c.sendTimeIst, days: c.days, sendOnHolidays: c.sendOnHolidays, parseError: null, updatedAt,
      };
    }
    // Off (enabled !== true) or invalid: show what is stored, as-is (invalid entries visible so they can be removed).
    const to = displayList(value.recipients);
    // An OFF row is not validated by the sender; still surface a recipient problem so it is fixed before turning on.
    const offCheck = parsed.kind === 'off' ? checkTrackerRecipients(value.recipients, value.cc) : null;
    return {
      ...base,
      configured: true,
      enabled: value.enabled === true,
      recipients: to,
      cc: minus(displayList(value.cc), to),
      sendTimeIst: typeof value.sendTimeIst === 'string' ? value.sendTimeIst.trim() : value.sendTimeIst === undefined ? DEFAULT_SEND_TIME_IST : String(value.sendTimeIst),
      days: Array.isArray(value.days) && value.days.every((d) => typeof d === 'number')
        ? [...new Set(value.days as number[])].sort((a, b) => a - b)
        : value.days === undefined ? [...DEFAULT_DAYS] : [],
      sendOnHolidays: typeof value.sendOnHolidays === 'boolean' ? value.sendOnHolidays : true,
      parseError: parsed.kind === 'invalid'
        ? parsed.error
        : offCheck && offCheck.errors.length ? `Invalid payoutTracker setting: ${offCheck.errors.join('; ')}` : null,
      updatedAt,
    };
  }

  /** GET /v1/gifsy/clients/:slug/payout-tracker */
  async get(user: JwtPayload, slug: string): Promise<PayoutTrackerRecipientsView> {
    await this.consoleClient(user, slug, false);
    return this.view(user, slug);
  }

  /** PUT /v1/gifsy/clients/:slug/payout-tracker/recipients { recipients, cc, expectedUpdatedAt } */
  async update(user: JwtPayload, slug: string, dto: UpdatePayoutTrackerRecipientsInput): Promise<PayoutTrackerRecipientsSaveResult> {
    await this.consoleClient(user, slug, true);
    const row = await this.row(slug);
    if (!row) throw new UnprocessableEntityException(NOT_SET_UP_MESSAGE);
    const stored = row.settingValue;
    if (!isPlainObject(stored)) {
      throw new UnprocessableEntityException('The stored daily-email setting is damaged (not an object) — ask the Gifsy tech team to fix it.');
    }
    if (row.updatedAt.toISOString() !== dto.expectedUpdatedAt) throw new ConflictException(STALE_MESSAGE);

    const check = checkTrackerRecipients(dto.recipients, dto.cc);
    if (check.errors.length) throw new BadRequestException(describeProblems(check));

    const beforeTo = displayList(stored.recipients);
    const beforeCc = minus(displayList(stored.cc), beforeTo);
    const added = { to: minus(check.recipients, beforeTo), cc: minus(check.cc, beforeCc) };
    const removed = { to: minus(beforeTo, check.recipients), cc: minus(beforeCc, check.cc) };
    const notes = {
      duplicatesRemoved: [...new Set(check.duplicates.map((d) => d.value))],
      ccAlsoInTo: check.ccAlsoInTo,
    };
    // Compared against the stored value exactly as stored: a re-order, or folding a stored case/whitespace variant,
    // is still a write (and is audited).
    const changed = JSON.stringify(stored.recipients ?? []) !== JSON.stringify(check.recipients)
      || JSON.stringify(stored.cc ?? []) !== JSON.stringify(check.cc);
    if (!changed) return { ...(await this.view(user, slug)), changed: false, added, removed, ...notes };

    // Only recipients + cc change; every other key of the stored value is carried over untouched.
    const nextValue = { ...stored, recipients: check.recipients, cc: check.cc };
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.programSetting.updateMany({
        where: { id: row.id, updatedAt: row.updatedAt },
        data: { settingValue: nextValue, updatedById: user.sub, updatedAt: new Date() },
      });
      if (res.count !== 1) throw new ConflictException(STALE_MESSAGE);
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: PAYOUT_TRACKER_RECIPIENTS_AUDIT,
          entityId: slug,
          actorId: user.sub,
          oldValues: { toCount: beforeTo.length, ccCount: beforeCc.length, recipients: beforeTo, cc: beforeCc },
          newValues: { toCount: check.recipients.length, ccCount: check.cc.length },
          metadata: {
            slug,
            key: PAYOUT_TRACKER_SETTING_KEY,
            before: { to: beforeTo.length, cc: beforeCc.length, total: beforeTo.length + beforeCc.length },
            after: { to: check.recipients.length, cc: check.cc.length, total: check.total },
            added,
            removed,
            ...notes,
            ...(user.assumed ? { assumed: true, actorClientId: user.clientId } : {}),
          },
        },
      });
    });
    return { ...(await this.view(user, slug)), changed: true, added, removed, ...notes };
  }
}

const quote = (xs: string[]) => xs.map((x) => `"${x}"`).join(', ');

/** One readable 400 message naming EVERY problem (each invalid entry listed). */
export function describeProblems(check: TrackerRecipientCheck): string {
  const parts: string[] = [];
  for (const f of check.notAList) parts.push(`${f === 'recipients' ? 'To' : 'CC'} must be a list of email addresses.`);
  const badTo = check.invalid.filter((i) => i.field === 'recipients').map((i) => i.value);
  const badCc = check.invalid.filter((i) => i.field === 'cc').map((i) => i.value);
  if (badTo.length || badCc.length) {
    const n = badTo.length + badCc.length;
    const where = [badTo.length ? `To: ${quote(badTo)}` : '', badCc.length ? `CC: ${quote(badCc)}` : ''].filter(Boolean).join('; ');
    parts.push(`${n} ${n === 1 ? 'entry is' : 'entries are'} not a valid email address — ${where}.`);
  }
  if (check.emptyTo) parts.push('Add at least one address to To.');
  if (check.overLimit) parts.push(`To + CC has ${check.total} distinct addresses — at most ${MAX_TOTAL_RECIPIENTS} are allowed.`);
  return parts.length ? `Nothing was saved. ${parts.join(' ')}` : `Nothing was saved. ${check.errors.join('; ')}`;
}
