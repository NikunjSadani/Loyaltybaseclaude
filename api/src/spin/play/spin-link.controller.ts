import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Headers,
  HttpCode,
  Injectable,
  Param,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/roles.decorator';
import { trustedClientIp } from '../../scratch/public/scratch-public-limits';
import { PanPhotoInterceptor } from './pan-photo.interceptor';
import { SpinLinkService, type SpinLinkActor } from './spin-link.service';
import { SpinClaimDto, SpinGiftDto, SpinMobileDto, SpinRequestDto, SpinVerifyOtpDto } from './spin-play.dto';
import { SpinPlayService } from './spin-play.service';
import { clearedSessionCookie, sessionCookie } from './spin-session';

type HeaderBag = Record<string, string | undefined>;
type LinkRequest = Request & { spinActor?: SpinLinkActor };
const NO_STORE = ['Cache-Control', 'private, no-store'] as const;
/** Set by the Next proxy from the host, after removing any value the browser sent. */
const HOST = 'x-tenant-slug';

/** Runs before the upload interceptor, so nobody without a session can make the server read a file. */
@Injectable()
export class SpinSessionGuard implements CanActivate {
  constructor(private readonly link: SpinLinkService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<LinkRequest>();
    req.spinActor = await this.link.actorFor(req.headers[HOST] as string | undefined, String(req.params.code), req.headers.cookie);
    return true;
  }
}

/**
 * /v1/public/spin/campaigns/:code (browser: /api/public/spin/campaigns/:code): the wheel without a Loyaltybase login.
 * @SkipThrottle as on the scratch page: behind the proxy all visitors share one req.ip. Limits are in SpinRateLimit.
 */
@Public()
@SkipThrottle()
@Controller('public/spin/campaigns/:code')
export class SpinLinkController {
  constructor(
    private readonly link: SpinLinkService,
    private readonly play: SpinPlayService,
  ) {}

  @Get()
  @Header(...NO_STORE)
  campaign(@Param('code') code: string, @Headers(HOST) host?: string) {
    return this.link.campaign(host, code);
  }

  @Post('mobile')
  @HttpCode(200)
  @Header(...NO_STORE)
  checkMobile(@Param('code') code: string, @Body() dto: SpinMobileDto, @Headers() headers: HeaderBag) {
    return this.link.checkMobile(headers[HOST], code, dto.mobile, trustedClientIp(headers));
  }

  @Post('otp')
  @HttpCode(200)
  @Header(...NO_STORE)
  sendOtp(@Param('code') code: string, @Body() dto: SpinMobileDto, @Headers() headers: HeaderBag) {
    return this.link.sendOtp(headers[HOST], code, dto.mobile, trustedClientIp(headers));
  }

  @Post('otp/verify')
  @HttpCode(200)
  @Header(...NO_STORE)
  async verifyOtp(@Param('code') code: string, @Body() dto: SpinVerifyOtpDto, @Headers() headers: HeaderBag, @Res({ passthrough: true }) res: Response) {
    const s = await this.link.verifyOtp(headers[HOST], code, dto, trustedClientIp(headers), headers['user-agent']);
    res.append('Set-Cookie', sessionCookie(s.code, s.token));
    return s.answer;
  }

  @Post('logout')
  @HttpCode(200)
  @Header(...NO_STORE)
  async logout(@Param('code') code: string, @Headers() headers: HeaderBag, @Res({ passthrough: true }) res: Response) {
    const done = await this.link.logout(headers[HOST], code, headers.cookie);
    res.append('Set-Cookie', clearedSessionCookie(done.code));
    return { loggedOut: true };
  }

  @Get('outlets')
  @UseGuards(SpinSessionGuard)
  @Header(...NO_STORE)
  outlets(@Req() req: LinkRequest) {
    return this.link.outlets(req.spinActor!);
  }

  @Get('outlets/:entryId')
  @UseGuards(SpinSessionGuard)
  @Header(...NO_STORE)
  state(@Req() req: LinkRequest, @Param('entryId') entryId: string) {
    return this.play.state(req.spinActor!, entryId);
  }

  @Post('outlets/:entryId/spin')
  @HttpCode(200)
  @UseGuards(SpinSessionGuard)
  @Header(...NO_STORE)
  spin(@Req() req: LinkRequest, @Param('entryId') entryId: string, @Body() dto: SpinRequestDto) {
    return this.play.spin(req.spinActor!, entryId, dto.requestKey);
  }

  @Post('outlets/:entryId/gift')
  @HttpCode(200)
  @UseGuards(SpinSessionGuard)
  @Header(...NO_STORE)
  chooseGift(@Req() req: LinkRequest, @Param('entryId') entryId: string, @Body() dto: SpinGiftDto) {
    return this.play.chooseGift(req.spinActor!, entryId, dto.prizeId);
  }

  @Post('outlets/:entryId/claim')
  @HttpCode(200)
  @UseGuards(SpinSessionGuard)
  @UseInterceptors(PanPhotoInterceptor)
  @Header(...NO_STORE)
  submitClaim(@Req() req: LinkRequest, @Param('entryId') entryId: string, @Body() dto: SpinClaimDto, @UploadedFile() file?: Express.Multer.File) {
    return this.play.submitClaim(req.spinActor!, entryId, dto, file);
  }
}
