import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { GifsyRoleService } from '../../common/rbac/gifsy-role.service';
import { GifsyTenantGrantService } from '../../common/rbac/gifsy-tenant-grant.service';
import type { Permission } from '../../common/rbac/permissions';
import { REPORTS_CLIENT_ID } from '../../common/report-recipients';
import {
  checkTrackerRecipients,
  DEFAULT_DAYS,
  DEFAULT_SEND_TIME_IST,
  MAX_TOTAL_RECIPIENTS,
  normaliseTrackerEmail,
  parsePayoutTrackerConfig,
  PAYOUT_TRACKER_SETTING_KEY,
  type TrackerRecipientCheck,
} from './payout-tracker.config';

/** AuditLog.entityType for every change made through the recipients editor (entityId = client id). */
export const PAYOUT_TRACKER_RECIPIENTS_AUDIT = 'PAYOUT_TRACKER_RECIPIENTS';

/** A GIFSY_STAFF may READ the console section with this permission (+ a tenant grant). Nobody but GIFSY_ADMIN and the
 *  client's own CLIENT_ADMIN may write (owner decision 2026-12-02). */
export const PAYOUT_TRACKER_STAFF_READ_PERMISSION: Permission = 'tenancy:read';

export const NOT_SET_UP_MESSAGE = "The daily email isn't set up for this client — ask the Gifsy tech team";
export const STALE_MESSAGE = 'Someone changed this list — reload';
export const WRITE_FORBIDDEN_MESSAGE = 'Only a Gifsy Admin or the client’s own admin can change the daily email recipients.';
export const OPEN_A_CLIENT_MESSAGE = 'Open a client first (switch into the client) to see its daily email.';

/** Where the call came from: the Gifsy console client page (target = :slug) or the client admin portal (target = the
 *  session's own tenant — never a slug from the request). */
export type EditorVia = 'gifsy-console' | 'client-admin';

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
  /** Technical reason the scheduled send would refuse this row (null when valid). Kept for support/debugging. */
  parseError: string | null;
  /** The same problems in plain words, for the screen. [] when valid. */
  problems: string[];
  /** The row's updatedAt (ISO), for display. */
  updatedAt: string | null;
  /** Opaque token of the row as loaded (updatedAt + a hash of the stored value). Send it back on PUT as
   *  expectedVersion: ANY change since — including a raw database edit that did not bump updatedAt — is a 409. */
  version: string | null;
  /** May THIS caller save changes? The API enforces it regardless. */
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
  /** Same-list duplicates collapsed on save (shown to the user — never silently dropped). */
  duplicatesRemoved: string[];
  /** CC entries dropped because they are already in To. */
  ccAlsoInTo: string[];
}

export interface UpdatePayoutTrackerRecipientsInput {
  recipients: string[];
  cc: string[];
  expectedVersion: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Display-only list from a stored value: normalised + deduped, invalid entries KEPT so they can be seen/removed. */
function displayList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const e = normaliseTrackerEmail(typeof item === 'string' ? item : String(item));
    if (e && !out.includes(e)) out.push(e);
  }
  return out;
}

const minus = (a: string[], b: string[]) => {
  const s = new Set(b);
  return a.filter((x) => !s.has(x));
};

/** Version token: changes whenever updatedAt OR the stored JSON changes. */
function versionOf(updatedAt: Date, value: unknown): string {
  const h = createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);
  return `${updatedAt.toISOString()}|${h}`;
}

const quote = (xs: string[]) => xs.map((x) => `"${x}"`).join(', ');
const LIST_NAME = { recipients: 'To', cc: 'CC' } as const;

/** Plain-English problems of a recipient check (shared by the 400 message and the view). */
function recipientProblems(check: TrackerRecipientCheck): string[] {
  const parts: string[] = [];
  for (const f of check.notAList) parts.push(`${LIST_NAME[f]} must be a list of email addresses.`);
  const badTo = check.invalid.filter((i) => i.field === 'recipients').map((i) => i.value);
  const badCc = check.invalid.filter((i) => i.field === 'cc').map((i) => i.value);
  if (badTo.length || badCc.length) {
    const n = badTo.length + badCc.length;
    const where = [badTo.length ? `To: ${quote(badTo)}` : '', badCc.length ? `CC: ${quote(badCc)}` : ''].filter(Boolean).join('; ');
    parts.push(`${n} ${n === 1 ? 'entry is' : 'entries are'} not a valid email address — ${where}.`);
  }
  if (check.emptyTo) parts.push('To has no addresses — at least one is needed.');
  if (check.overLimit) parts.push(`To + CC has ${check.total} distinct addresses — at most ${MAX_TOTAL_RECIPIENTS} are allowed.`);
  return parts;
}

/** One readable 400 message naming EVERY problem (each invalid entry listed). */
export function describeProblems(check: TrackerRecipientCheck): string {
  const parts = recipientProblems(check).map((p) => p.replace('To has no addresses — at least one is needed.', 'Add at least one address to To.'));
  return parts.length ? `Nothing was saved. ${parts.join(' ')}` : `Nothing was saved. ${check.errors.join('; ')}`;
}

/** Plain-English problems of a stored row (recipients + the read-only schedule fields). */
function storedProblems(value: Record<string, unknown>, parseError: string | null): string[] {
  const out = recipientProblems(checkTrackerRecipients(value.recipients, value.cc));
  if (parseError) {
    if (parseError.includes('sendTimeIst')) out.push('The send time is not valid — Gifsy needs to fix it.');
    if (/(^|[ :;])days must/.test(parseError)) out.push('The send days are not valid — Gifsy needs to fix them.');
    if (parseError.includes('sendOnHolidays')) out.push('The holiday setting is not valid — Gifsy needs to fix it.');
  }
  return out;
}

/**
 * The daily payout-tracker email's To / CC lists (ProgramSetting(clientId, 'payoutTracker')).
 *
 * Edits ONLY `recipients` + `cc` of the EXISTING row; `enabled`, `sendTimeIst`, `days`, `sendOnHolidays` (and any other
 * key) are carried over untouched. No row ⇒ refused (this editor never creates one).
 *
 * Access (owner decision 2026-12-02 — "gifsy admin and client admin"):
 *   - Gifsy console (/v1/gifsy/clients/:slug/payout-tracker…): GIFSY_ADMIN reads + writes any client; GIFSY_STAFF may
 *     only READ, with tenancy:read AND a tenant grant for the client.
 *   - Client admin portal (/v1/admin/payout-tracker…): the client's CLIENT_ADMIN reads + writes its OWN tenant — the
 *     tenant comes from the session, never the request; a GIFSY_ADMIN assumed into a tenant may do the same there.
 *   - Everyone else → 403.
 * Validation reuses checkTrackerRecipients — the SAME rules the scheduled sender applies.
 * Optimistic concurrency: the caller sends the `version` it loaded (updatedAt + value hash); the write is a
 * compare-and-set on BOTH updatedAt and the stored value, so a change by anyone (incl. a raw SQL edit) is a 409.
 * Every change is audit-logged with the actor's role and where it was made.
 */
@Injectable()
export class PayoutTrackerRecipientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gifsyRoles: GifsyRoleService,
    private readonly grants: GifsyTenantGrantService,
  ) {}

  private async assertClientExists(clientId: string): Promise<void> {
    const c = await this.prisma.client.findUnique({ where: { id: clientId }, select: { id: true } });
    if (!c || clientId === REPORTS_CLIENT_ID) throw new NotFoundException(`Client "${clientId}" not found.`);
  }

  /** Gifsy console target (:slug). Returns whether the caller may edit. */
  private async consoleAccess(user: JwtPayload, slug: string, write: boolean): Promise<boolean> {
    if (user.role === 'GIFSY_ADMIN') {
      await this.assertClientExists(slug);
      return true;
    }
    if (user.role === 'GIFSY_STAFF' && !write) {
      const perms = await this.gifsyRoles.getPermissions(user.gifsyRoleId);
      if (!perms.has(PAYOUT_TRACKER_STAFF_READ_PERMISSION)) {
        throw new ForbiddenException(`Forbidden: missing permission ${PAYOUT_TRACKER_STAFF_READ_PERMISSION}`);
      }
      if (!(await this.grants.hasGrantUncached(user.sub, slug))) throw new ForbiddenException('You do not have access to this client.');
      await this.assertClientExists(slug);
      return false;
    }
    throw new ForbiddenException(write ? WRITE_FORBIDDEN_MESSAGE : 'Forbidden');
  }

  /** Client-admin portal target: the SESSION's own tenant. CLIENT_ADMIN, or a GIFSY_ADMIN assumed into the tenant. */
  private async tenantAccess(user: JwtPayload): Promise<string> {
    const ok = user.role === 'CLIENT_ADMIN' || (user.role === 'GIFSY_ADMIN' && user.assumed === true);
    if (!ok) throw new ForbiddenException(user.role === 'GIFSY_ADMIN' ? OPEN_A_CLIENT_MESSAGE : 'Forbidden');
    const clientId = user.clientId;
    if (!clientId || clientId === REPORTS_CLIENT_ID) throw new BadRequestException(OPEN_A_CLIENT_MESSAGE);
    await this.assertClientExists(clientId);
    return clientId;
  }

  private row(clientId: string) {
    return this.prisma.programSetting.findUnique({
      where: { clientId_settingKey: { clientId, settingKey: PAYOUT_TRACKER_SETTING_KEY } },
      select: { id: true, settingValue: true, updatedAt: true },
    });
  }

  private async view(clientId: string, canEdit: boolean): Promise<PayoutTrackerRecipientsView> {
    const [row, last] = await Promise.all([
      this.row(clientId),
      this.prisma.auditLog.findFirst({
        where: { entityType: PAYOUT_TRACKER_RECIPIENTS_AUDIT, entityId: clientId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, actor: { select: { name: true } } },
      }),
    ]);
    const lastChange = last ? { byName: last.actor?.name ?? 'Unknown', at: last.createdAt } : null;
    const base = { slug: clientId, canEdit, maxTotalRecipients: MAX_TOTAL_RECIPIENTS, lastChange };
    const empty = { recipients: [], cc: [], sendTimeIst: DEFAULT_SEND_TIME_IST, days: [...DEFAULT_DAYS], sendOnHolidays: true };
    if (!row) {
      return { ...base, ...empty, configured: false, enabled: false, parseError: null, problems: [], updatedAt: null, version: null };
    }
    const updatedAt = row.updatedAt.toISOString();
    const version = versionOf(row.updatedAt, row.settingValue);
    const value = row.settingValue;
    if (!isPlainObject(value)) {
      return {
        ...base, ...empty, configured: true, enabled: false, updatedAt, version,
        parseError: 'payoutTracker setting is not an object',
        problems: ['The saved setting is damaged — Gifsy needs to fix it before the email can go.'],
      };
    }
    const parsed = parsePayoutTrackerConfig(value);
    if (parsed.kind === 'on') {
      const c = parsed.config;
      return {
        ...base, configured: true, enabled: true, recipients: c.recipients, cc: c.cc,
        sendTimeIst: c.sendTimeIst, days: c.days, sendOnHolidays: c.sendOnHolidays,
        parseError: null, problems: [], updatedAt, version,
      };
    }
    // Off (enabled !== true) or invalid: show what is stored (invalid entries visible so they can be removed). An OFF
    // row is not validated by the sender, but a recipient problem is still reported so it is fixed before turning on.
    const to = displayList(value.recipients);
    const recipientCheck = checkTrackerRecipients(value.recipients, value.cc);
    const parseError = parsed.kind === 'invalid'
      ? parsed.error
      : recipientCheck.errors.length ? `Invalid payoutTracker setting: ${recipientCheck.errors.join('; ')}` : null;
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
      parseError,
      problems: storedProblems(value, parseError),
      updatedAt,
      version,
    };
  }

  // ── Gifsy console ────────────────────────────────────────────────────────────────────────────────────────

  /** GET /v1/gifsy/clients/:slug/payout-tracker */
  async getForConsole(user: JwtPayload, slug: string): Promise<PayoutTrackerRecipientsView> {
    const canEdit = await this.consoleAccess(user, slug, false);
    return this.view(slug, canEdit);
  }

  /** PUT /v1/gifsy/clients/:slug/payout-tracker/recipients — GIFSY_ADMIN only. */
  async updateForConsole(user: JwtPayload, slug: string, dto: UpdatePayoutTrackerRecipientsInput): Promise<PayoutTrackerRecipientsSaveResult> {
    await this.consoleAccess(user, slug, true);
    return this.write(user, slug, dto, 'gifsy-console');
  }

  // ── Client admin portal (session-scoped) ──────────────────────────────────────────────────────────────────

  /** GET /v1/admin/payout-tracker */
  async getForTenant(user: JwtPayload): Promise<PayoutTrackerRecipientsView> {
    const clientId = await this.tenantAccess(user);
    return this.view(clientId, true);
  }

  /** PUT /v1/admin/payout-tracker/recipients */
  async updateForTenant(user: JwtPayload, dto: UpdatePayoutTrackerRecipientsInput): Promise<PayoutTrackerRecipientsSaveResult> {
    const clientId = await this.tenantAccess(user);
    return this.write(user, clientId, dto, 'client-admin');
  }

  // ── The write (authorisation already done) ────────────────────────────────────────────────────────────────

  private async write(user: JwtPayload, clientId: string, dto: UpdatePayoutTrackerRecipientsInput, via: EditorVia): Promise<PayoutTrackerRecipientsSaveResult> {
    const row = await this.row(clientId);
    if (!row) throw new UnprocessableEntityException(NOT_SET_UP_MESSAGE);
    const stored = row.settingValue;
    if (!isPlainObject(stored)) {
      throw new UnprocessableEntityException('The saved daily-email setting is damaged — ask the Gifsy tech team to fix it. Nothing was changed.');
    }
    if (versionOf(row.updatedAt, stored) !== dto.expectedVersion) throw new ConflictException(STALE_MESSAGE);

    const check = checkTrackerRecipients(dto.recipients, dto.cc);
    if (check.errors.length) throw new BadRequestException(describeProblems(check));

    const beforeTo = displayList(stored.recipients);
    const beforeCc = minus(displayList(stored.cc), beforeTo);
    const added = { to: minus(check.recipients, beforeTo), cc: minus(check.cc, beforeCc) };
    const removed = { to: minus(beforeTo, check.recipients), cc: minus(beforeCc, check.cc) };
    const notes = { duplicatesRemoved: [...new Set(check.duplicates.map((d) => normaliseTrackerEmail(d.value)))], ccAlsoInTo: check.ccAlsoInTo };
    const canEdit = true;
    // Compared with the stored value exactly as stored: a re-order, or folding a stored case/whitespace variant,
    // is still a write (and is audited).
    const changed = JSON.stringify(stored.recipients ?? []) !== JSON.stringify(check.recipients)
      || JSON.stringify(stored.cc ?? []) !== JSON.stringify(check.cc);
    if (!changed) return { ...(await this.view(clientId, canEdit)), changed: false, added, removed, ...notes };

    // Only recipients + cc change; every other key of the stored value is carried over untouched.
    const nextValue = { ...stored, recipients: check.recipients, cc: check.cc };
    await this.prisma.$transaction(async (tx) => {
      // Compare-and-set on BOTH updatedAt and the stored value (jsonb equality) — a concurrent save, or a raw edit
      // that did not bump updatedAt, makes this match nothing → 409, nothing written.
      const res = await tx.programSetting.updateMany({
        where: { id: row.id, updatedAt: row.updatedAt, settingValue: { equals: stored as Prisma.InputJsonValue } },
        data: { settingValue: nextValue as Prisma.InputJsonValue, updatedById: user.sub, updatedAt: new Date() },
      });
      if (res.count !== 1) throw new ConflictException(STALE_MESSAGE);
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: PAYOUT_TRACKER_RECIPIENTS_AUDIT,
          entityId: clientId,
          actorId: user.sub,
          // The stored lists EXACTLY as read (not normalised) — enough to restore the previous state.
          oldValues: {
            toCount: beforeTo.length,
            ccCount: beforeCc.length,
            recipients: (stored.recipients ?? null) as Prisma.InputJsonValue,
            cc: (stored.cc ?? null) as Prisma.InputJsonValue,
          },
          newValues: { toCount: check.recipients.length, ccCount: check.cc.length },
          metadata: {
            clientId,
            key: PAYOUT_TRACKER_SETTING_KEY,
            via,
            actorRole: user.role,
            actorKind: user.role === 'CLIENT_ADMIN' ? 'client-admin' : 'gifsy',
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
    return { ...(await this.view(clientId, canEdit)), changed: true, added, removed, ...notes };
  }
}
