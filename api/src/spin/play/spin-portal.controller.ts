import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { CurrentUser, type JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { PanPhotoInterceptor } from './pan-photo.interceptor';
import { SpinClaimDto, SpinGiftDto, SpinRequestDto } from './spin-play.dto';
import { SpinPlayService } from './spin-play.service';
import { SPIN_PARTNER_ROLES, SpinPortalService } from './spin-portal.service';

const NO_STORE = ['Cache-Control', 'private, no-store'] as const;
const PARTNER = 'x-active-partner-id';

/** /v1/spin/partner: the wheel inside the partner portal. The same answers and rules as the link door. */
@Roles(...SPIN_PARTNER_ROLES)
@UseGuards(SpinFeatureGuard)
@Controller('spin/partner')
export class SpinPortalController {
  constructor(
    private readonly portal: SpinPortalService,
    private readonly play: SpinPlayService,
  ) {}

  @Get('outlets')
  @Header(...NO_STORE)
  outlets(@CurrentUser() user: JwtPayload, @Headers(PARTNER) partnerId?: string) {
    return this.portal.outlets(user, partnerId);
  }

  @Get('outlets/:entryId')
  @Header(...NO_STORE)
  async state(@CurrentUser() user: JwtPayload, @Param('entryId') entryId: string, @Headers(PARTNER) partnerId?: string) {
    return this.play.state(await this.portal.actorFor(user, partnerId), entryId);
  }

  @Post('outlets/:entryId/spin')
  @HttpCode(200)
  @Header(...NO_STORE)
  async spin(@CurrentUser() user: JwtPayload, @Param('entryId') entryId: string, @Body() dto: SpinRequestDto, @Headers(PARTNER) partnerId?: string) {
    return this.play.spin(await this.portal.actorFor(user, partnerId), entryId, dto.requestKey);
  }

  @Post('outlets/:entryId/gift')
  @HttpCode(200)
  @Header(...NO_STORE)
  async chooseGift(@CurrentUser() user: JwtPayload, @Param('entryId') entryId: string, @Body() dto: SpinGiftDto, @Headers(PARTNER) partnerId?: string) {
    return this.play.chooseGift(await this.portal.actorFor(user, partnerId), entryId, dto.prizeId);
  }

  @Post('outlets/:entryId/claim')
  @HttpCode(200)
  @UseInterceptors(PanPhotoInterceptor)
  @Header(...NO_STORE)
  async submitClaim(
    @CurrentUser() user: JwtPayload,
    @Param('entryId') entryId: string,
    @Body() dto: SpinClaimDto,
    @UploadedFile() file?: Express.Multer.File,
    @Headers(PARTNER) partnerId?: string,
  ) {
    return this.play.submitClaim(await this.portal.actorFor(user, partnerId), entryId, dto, file);
  }
}
