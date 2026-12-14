import { CanActivate, ConflictException, ExecutionContext, Injectable, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * ⚠️ PLATFORM-WIDE (owner-approved 2026-12-12) — "expected identity" check for writes from a stale browser tab.
 *
 * The browser's session is ONE httpOnly cookie shared by every tab. So a page loaded as user A (or, for a Gifsy
 * operator, while working in client X) keeps a half-filled form while another tab signs in as B (or assumes client
 * Y / exits). Without this check, tab 1's Save is authorised, audited and scoped as B / Y.
 *
 * The web app (platform SessionExpiryGuard + lib/page-identity) stamps every same-origin MUTATING `/api/*` request
 * with the identity the PAGE was loaded with:
 *   - `x-expected-user`:   the user id (JWT `sub`)
 *   - `x-expected-tenant`: the effective tenant (JWT `clientId` — for an assumed operator token that IS the assumed
 *                          client; for an un-assumed operator it is the operator's home client)
 *   - `x-expected-partner`: partner logins only — the active OUTLET the page was loaded for: the `active_partner_id`
 *                          selection, or `own` (no selection = the login's own outlet). Compared with the outlet this
 *                          request will actually act on: its `x-active-partner-id` (set by the proxy SOLELY from that
 *                          cookie), or the login's own partner when absent — the same rule as resolveActivePartnerId
 *                          (common/partner-group.helper.ts). Only when the caller is a partner role.
 * If a header is PRESENT and differs from the verified token → 409 with a plain message and
 * `details.code = 'SESSION_IDENTITY_CHANGED'` (+ response header `x-session-identity: changed`).
 *
 * Fail-safe / backward compatible:
 *   - a header that is ABSENT (or empty) is not checked → API scripts, webhooks, server actions, the mobile/OTP flow,
 *     older front ends and the public scratch outlet pages are unaffected;
 *   - only POST / PUT / PATCH / DELETE are checked — reads never are;
 *   - @Public() routes and the auth endpoints (`/auth/*`: login, verify-otp, refresh, logout-all, assume/exit-tenant,
 *     me) are exempt: they are how a session is created or changed, so they must never be blocked by the old one.
 *
 * Registered as an APP_GUARD right AFTER JwtAuthGuard (req.user is the verified payload there; req.user.clientId is
 * exactly what TenantGuard stamps as req.tenantId) and BEFORE RolesGuard — so a stale tab of a different ROLE gets
 * this clear "reload" message rather than a misleading "no permission" 403.
 */
export const EXPECTED_USER_HEADER = 'x-expected-user';
export const EXPECTED_TENANT_HEADER = 'x-expected-tenant';
export const EXPECTED_PARTNER_HEADER = 'x-expected-partner';
/** Proxy-injected active-outlet selector (the `active_partner_id` cookie). */
export const ACTIVE_PARTNER_HEADER = 'x-active-partner-id';
/** `x-expected-partner` value meaning "no outlet selection — the login's own outlet". */
export const OWN_PARTNER = 'own';
const PARTNER_ROLES = new Set(['SSS', 'WHOLESALER', 'SUB_STOCKIST']);
const UNKNOWN = Symbol('own-partner-unknown');
export const SESSION_IDENTITY_HEADER = 'x-session-identity';
export const SESSION_IDENTITY_CHANGED_CODE = 'SESSION_IDENTITY_CHANGED';
export const SESSION_IDENTITY_CHANGED_MESSAGE =
  'This page belongs to a different sign-in. Reload the page to continue.';

const CHECKED_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** `/auth/...` with or without the global `/v1` prefix (and nothing else that merely contains "auth"). */
const AUTH_PATH = /^\/(?:v1\/)?auth(?:\/|$)/i;

type Req = {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers?: Record<string, string | string[] | undefined>;
  user?: { sub?: unknown; clientId?: unknown; role?: unknown };
};

function headerValue(req: Req, name: string): string | undefined {
  const raw = req.headers?.[name];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

@Injectable()
export class ExpectedIdentityGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    // Only needed for the rare partner case "own" vs an explicit id (one indexed lookup); @Optional for unit tests.
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>('isPublic', [context.getHandler(), context.getClass()]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<Req>();
    if (!CHECKED_METHODS.has(String(req.method ?? '').toUpperCase())) return true;

    const path = String(req.originalUrl ?? req.url ?? '').split('?')[0];
    if (AUTH_PATH.test(path)) return true;

    const expectedUser = headerValue(req, EXPECTED_USER_HEADER);
    const expectedTenant = headerValue(req, EXPECTED_TENANT_HEADER);
    const expectedPartner = headerValue(req, EXPECTED_PARTNER_HEADER);
    if (expectedUser === undefined && expectedTenant === undefined && expectedPartner === undefined) return true;

    // No verified user here means JwtAuthGuard let it through as public — nothing to compare against.
    const user = req.user;
    if (!user) return true;

    const userMismatch = expectedUser !== undefined && expectedUser !== String(user.sub ?? '');
    const tenantMismatch = expectedTenant !== undefined && expectedTenant !== String(user.clientId ?? '');
    const partnerMismatch =
      !userMismatch && !tenantMismatch && expectedPartner !== undefined && PARTNER_ROLES.has(String(user.role ?? ''))
        ? !(await this.samePartner(expectedPartner, headerValue(req, ACTIVE_PARTNER_HEADER), user))
        : false;
    if (!userMismatch && !tenantMismatch && !partnerMismatch) return true;

    const mismatch = [userMismatch && 'user', tenantMismatch && 'tenant', partnerMismatch && 'partner'].filter(Boolean).join('+');
    try {
      const res = context.switchToHttp().getResponse<{ setHeader?: (k: string, v: string) => void }>();
      res?.setHeader?.(SESSION_IDENTITY_HEADER, 'changed');
      res?.setHeader?.('cache-control', 'private, no-store');
    } catch {
      /* the marker must never mask the 409 */
    }
    throw new ConflictException({
      message: SESSION_IDENTITY_CHANGED_MESSAGE,
      details: {
        code: SESSION_IDENTITY_CHANGED_CODE,
        mismatch,
      },
    });
  }

  /**
   * Is the outlet this request acts on the one the page was loaded for? Equal selectors → same (no DB). Two different
   * explicit ids → DIFFERENT (refused) — even when the page's outlet is no longer operable: fail SAFE, a form filled
   * for outlet X must never land on another outlet; the rare stale-at-load page gets the 409 and a reload fixes it
   * (owner/coordinator decision 2026-12-12). The only equivalence: "own" (no selection) vs the login's own partner
   * id written explicitly — one indexed lookup of the own partner. A failed lookup passes (never refuse on a DB blip).
   */
  private async samePartner(
    expected: string,
    appliedHeader: string | undefined,
    user: { sub?: unknown; clientId?: unknown },
  ): Promise<boolean> {
    const want = expected === OWN_PARTNER ? null : expected;
    const got = appliedHeader ?? null;
    if (want === got) return true;
    if (want !== null && got !== null) return false;
    const own = await this.ownPartnerId(user);
    if (own === UNKNOWN) return true;
    return (want ?? got) === own; // the explicit side names the own outlet
  }

  /** The login's own partner (resolveActivePartnerId's own-row rule), or UNKNOWN when it can't be read. */
  private async ownPartnerId(user: { sub?: unknown; clientId?: unknown }): Promise<string | null | typeof UNKNOWN> {
    if (!this.prisma) return UNKNOWN;
    try {
      const own = await this.prisma.channelPartner.findFirst({
        where: { userId: String(user.sub ?? ''), clientId: String(user.clientId ?? ''), deletedAt: null, isParent: false },
        select: { id: true },
      });
      return own?.id ?? null;
    } catch {
      return UNKNOWN;
    }
  }
}
