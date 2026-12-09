import {
  Controller, Post, Body, HttpCode, HttpStatus, Get, UseGuards, Headers, Logger,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { sessionFingerprint } from './session-fingerprint';
import { INTERNAL_SECRET_HEADER, isTrustedInternalCall } from '../common/internal-call';
import { SendOtpDto, VerifyOtpDto, RefreshTokenDto, AssumeTenantDto } from './dto/auth.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Public, Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator'
import { ThrottleByPhone } from '../common/guards/identity-throttler.guard';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ScratchOnlyAllowed } from '../scratch/scratch-only/scratch-only-allowed.decorator';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(private readonly authService: AuthService) {}

  /**
   * Step 1 — Request OTP (tightly rate-limited: 5 requests per minute per PHONE). Keyed on the body
   * phone, not the IP: logins arrive via the Next server action, so the IP is one shared value and an
   * IP key refused unrelated users (IdentityThrottlerGuard). The DB per-phone cap in sendOtp stays the
   * cross-instance backstop.
   */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ThrottleByPhone()
  @Post('send-otp')
  @HttpCode(HttpStatus.OK)
  async sendOtp(@Body() dto: SendOtpDto) {
    return this.authService.sendOtp(dto.phone, dto.channel, dto.clientId);
  }

  /** Step 2 — Verify OTP and receive tokens (10 attempts per minute per PHONE — see send-otp). */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ThrottleByPhone()
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(@Body() dto: VerifyOtpDto) {
    return this.authService.verifyOtp(dto.phone, dto.otp, dto.clientId);
  }

  /**
   * Refresh access token. Stays IP-keyed (no identity before the refresh token is checked) but with
   * its OWN generous limit: every silent refresh is a server-side call from the Next proxy / server
   * action, so all users share one IP, and at the 60/min global default thousands of users renewing
   * their ~60m access token would 429 each other. Abuse is bounded anyway — every call is validated
   * against the DB (an unknown token is a cheap indexed miss) and the token is 80 random hex chars.
   */
  @Public()
  @Throttle({ default: { limit: 1000, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Body() dto: RefreshTokenDto,
    // F1/S3: the caller's RELATIVE budget (ms) — how long it will wait for this response. The service
    // never COMMITS a rotation after receipt + clamp(budget, 500ms, 4s), so a client that timed out is
    // never left holding a token the server already rotated. Relative → no cross-machine clock skew.
    // Absent / malformed → the server budget (4s).
    @Headers('x-refresh-budget-ms') budgetHeader?: string,
    // Secondary, shorten-only cap (epoch ms) for time lost before receipt (cold start) — see service.
    @Headers('x-refresh-deadline') deadlineHeader?: string,
    // S-H1(a): the BROWSER's User-Agent + UA client hints, forwarded by the Next proxy / route handler
    // (this request's own User-Agent is Node's). Honoured ONLY with the server-to-server secret
    // (x-internal-proxy-secret, see common/internal-call.ts); otherwise the fingerprint is UNKNOWN.
    @Headers(INTERNAL_SECRET_HEADER) internalSecret?: string,
    @Headers('x-client-user-agent') clientUa?: string,
    @Headers('x-client-ua-platform') clientPlatform?: string,
    @Headers('x-client-ua-mobile') clientMobile?: string,
  ) {
    const receivedAt = Date.now();
    const budget = Number(budgetHeader);
    const budgetMs = Number.isFinite(budget) && budget > 0 ? budget : undefined;
    const deadline = Number(deadlineHeader);
    const clientDeadlineMs = Number.isFinite(deadline) && deadline > 0 ? deadline : undefined;
    const trusted = isTrustedInternalCall(internalSecret);
    // M1 — only a TRUSTED call (our Next server, valid internal secret) is fingerprinted, from the browser's
    // x-client-* headers. Anything else — an untrusted call (missing / drifted secret, older frontend, a direct
    // caller) or a trusted call without x-client-user-agent — is UNKNOWN (null): never handed back, but never a
    // device mismatch either (no alarm, no lineage end). A non-browser UA also yields null (sessionFingerprint).
    const fingerprint = trusted && clientUa
      ? sessionFingerprint({ userAgent: clientUa, platform: clientPlatform, mobile: clientMobile })
      : null;
    if (!trusted && (clientUa || clientPlatform || clientMobile)) {
      // Our Next server sent browser headers without a valid secret: the secret is missing / drifted on one side.
      this.logger.warn('refresh: x-client-* received WITHOUT a valid x-internal-proxy-secret — ignored (device fingerprint unknown). Check INTERNAL_PROXY_SECRET on the API and frontend services.');
    }
    // L1: lets staging confirm the headers actually arrive through the proxy chain (never logs values).
    this.logger.debug(
      `refresh: x-refresh-budget-ms=${budgetMs ?? 'absent'} x-refresh-deadline=${clientDeadlineMs !== undefined ? 'present' : 'absent'} ` +
        `internal=${trusted ? 'trusted' : 'untrusted'} x-client-user-agent=${clientUa ? 'present' : 'absent'}`,
    );
    return this.authService.refreshToken(dto.refreshToken, { budgetMs, receivedAt, clientDeadlineMs, fingerprint });
  }

  /** Verify token is valid and return current user info */
  @UseGuards(JwtAuthGuard)
  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: lib/use-permissions.ts:128, lib/platform/use-auth-tenant.ts:22, components/pwa/PushSubscriptionManager.tsx:76
  @ScratchOnlyAllowed()
  @Get('me')
  me(@CurrentUser() user: JwtPayload) {
    // Flat `assumed`/`clientId` drive the operator "Working in <Brand>" banner (A2); the nested
    // `user` carries the real channelPartner/wallet/salesUser so /profile pages don't fall back to
    // the demo MOCK_PROFILE (#40). See AuthService.getMe.
    return this.authService.getMe(user);
  }

  /**
   * POST /v1/auth/logout-all — self-service "log out from all devices" (Feature 10-i).
   * Revokes every non-revoked session for the authenticated user. Authenticated route
   * (any logged-in role); the service scopes strictly to the caller's own user id.
   */
  @UseGuards(JwtAuthGuard)
  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: self-service "log out from all devices" (app/sales/profile/page.tsx:155 — the caller's own sessions)
  @ScratchOnlyAllowed()
  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  logoutAll(@CurrentUser() user: JwtPayload) {
    return this.authService.logoutAllSessions(user);
  }

  /**
   * POST /v1/auth/assume-tenant — A2 operator-context switcher (#51).
   * A GIFSY operator exchanges their session for one scoped to a tenant's context.
   * RBAC Option-X (P5): admits GIFSY_ADMIN (any assumable tenant) AND GIFSY_STAFF (ONLY a
   * tenant they hold a grant for — the service enforces the per-staff grant + audit-logs).
   * @Roles is the coarse floor; the real per-staff authorization is the grant check in the
   * service (mirrors the gifsy-staff controllers' service-re-gate pattern).
   */
  @Roles('GIFSY_ADMIN', 'GIFSY_STAFF')
  @Post('assume-tenant')
  @HttpCode(HttpStatus.OK)
  assumeTenant(@CurrentUser() user: JwtPayload, @Body() dto: AssumeTenantDto) {
    return this.authService.assumeTenant(user, dto.clientId);
  }

  /**
   * POST /v1/auth/exit-tenant — authoritative inverse of assume-tenant (#51 strand fix).
   * Re-mints a fresh UN-ASSUMED home session for the operator (from the assumed token's real
   * `sub`), so the FE can always exit even when the client-side home_token stash is gone.
   * The caller's current token here is the ASSUMED token (role GIFSY_ADMIN/STAFF passes @Roles);
   * identity is fixed to their own `sub`, so there is no cross-tenant/escalation surface.
   */
  @Roles('GIFSY_ADMIN', 'GIFSY_STAFF')
  @Post('exit-tenant')
  @HttpCode(HttpStatus.OK)
  exitTenant(@CurrentUser() user: JwtPayload) {
    return this.authService.exitTenant(user);
  }
}
