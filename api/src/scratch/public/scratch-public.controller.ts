import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { trustedClientIp } from './scratch-public-limits';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/roles.decorator';
import { ScratchPublicService } from './scratch-public.service';
import { ScratchRevealDto, ScratchUpiCaptureDto } from './scratch-public.dto';

/**
 * ScratchPublicController — /v1/public/scratch (SCRATCH-CARD-MODULE-DESIGN.md §5.3). TENANT-SCOPED.
 *
 * @Public: no session — the 128-bit link token is the sole authority. The request host's tenant arrives as
 * `x-tenant-slug`, which the Next proxy strips from the client request and re-sets from the host before the
 * `/api/*` → backend rewrite; the service requires it to equal the token's tenant.
 * @SkipThrottle: behind the rewrite every outlet shares one req.ip, so an IP bucket would be shared (2026-11
 * incident); abuse is capped per token in the DB + the scratch-scoped limiter instead (scratch-public-limits.ts), which
 * keys per-IP limits ONLY on an edge-stamped client IP (`trustedClientIp`) — never on req.ip.
 * Cache-Control no-store: the GET carries per-outlet data and must never be cached by a CDN or the browser.
 */
@Public()
@SkipThrottle()
@Controller('public/scratch')
export class ScratchPublicController {
  constructor(private readonly svc: ScratchPublicService) {}

  @Get(':token')
  @Header('Cache-Control', 'no-store')
  view(@Param('token') token: string, @Headers('x-tenant-slug') host?: string, @Headers() headers?: Record<string, string>) {
    return this.svc.view(token, host, trustedClientIp(headers));
  }

  @Post(':token/opened')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  opened(@Param('token') token: string, @Headers('x-tenant-slug') host?: string, @Headers() headers?: Record<string, string>) {
    return this.svc.opened(token, host, trustedClientIp(headers));
  }

  @Post(':token/upi')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  upi(
    @Param('token') token: string,
    @Body() dto: ScratchUpiCaptureDto,
    @Headers('x-tenant-slug') host?: string,
    @Headers() headers?: Record<string, string>,
  ) {
    return this.svc.captureUpi(token, host, dto, trustedClientIp(headers));
  }

  @Post(':token/reveal')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  reveal(
    @Param('token') token: string,
    @Body() dto?: ScratchRevealDto,
    @Headers('x-tenant-slug') host?: string,
    @Headers() headers?: Record<string, string>,
  ) {
    return this.svc.reveal(token, host, trustedClientIp(headers), dto?.revealKey);
  }
}
