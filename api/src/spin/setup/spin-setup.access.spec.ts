/** Role limits and guard of every Gifsy endpoint of the wheel; body validation of setup and list, with the app's own ValidationPipe settings. */
import 'reflect-metadata';
import { ValidationPipe, type Type } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinClaimsController } from '../claims/spin-claims.controller';
import { SpinDeliveryController } from '../delivery/spin-delivery.controller';
import { SpinConfirmUploadDto, SpinEntryListQueryDto, SpinPickDto, UpdateSpinEntryDto } from '../list/dto/spin-list.dto';
import { SpinListController } from '../list/spin-list.controller';
import { SpinHistoryController, SpinMessagesController } from '../messages/spin-messages.controller';
import { CloseSpinCampaignDto, CreateSpinRuleDto, SpinCampaignImageDto, UpdateSpinCampaignDto, UpdateSpinPrizeDto } from './dto/spin-setup.dto';
import { SpinSetupController } from './spin-setup.controller';

// A new endpoint fails this count on purpose: look at who may use it, then raise the number.
it.each([
  [SpinSetupController, 19],
  [SpinListController, 16],
  [SpinClaimsController, 8],
  [SpinDeliveryController, 14],
  [SpinMessagesController, 3],
  [SpinHistoryController, 1],
])('%p: every endpoint is Gifsy admin only, behind the wheel guard', (cls, count) => {
  const proto = cls.prototype as unknown as Record<string, object>;
  const handlers = Object.getOwnPropertyNames(proto).filter((m) => Reflect.getMetadata(METHOD_METADATA, proto[m]) !== undefined);
  expect(handlers).toHaveLength(count);
  expect(Reflect.getMetadata(GUARDS_METADATA, cls)).toContain(SpinFeatureGuard);
  for (const m of handlers) expect(new Reflector().getAllAndOverride(ROLES_KEY, [proto[m] as () => void, cls])).toEqual(['GIFSY_ADMIN']);
});

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
const parse = <T>(metatype: Type<T>, body: object, type: 'body' | 'query' = 'body') => pipe.transform(body, { type, metatype }) as Promise<T>;

describe('bodies', () => {
  const BAD: Array<[string, Type<unknown>, object]> = [
    ['a blank chance is not 0', CreateSpinRuleDto, { zoneName: 'N', winChanceBp: '', cap: 1 }],
    ['the text "false" is not a confirmation', CloseSpinCampaignDto, { version: 0, confirm: 'false' }],
    ['a missing version', CloseSpinCampaignDto, { confirm: true }],
    ['a date without a time zone', UpdateSpinCampaignDto, { version: 0, endAt: '2027-01-05T10:00:00' }],
    ['a client in the body', UpdateSpinCampaignDto, { version: 0, clientId: 'b' }],
    ['an image key in the body', UpdateSpinCampaignDto, { version: 0, look: { logoKey: 'kyc/x' } }],
    ['reserved units in the body', UpdateSpinPrizeDto, { version: 0, reserved: 0 }],
    ['null for a required name', UpdateSpinPrizeDto, { version: 0, name: null }],
    ['an unknown image slot', SpinCampaignImageDto, { version: '0', slot: 'templates' }],
    ['a bad filter value', SpinPickDto, { spinsMode: 'SET', tierId: 't', zoneName: 'N', spins: 1, filter: { zones: 'North' } }],
    ['spins used in the body', UpdateSpinEntryDto, { version: 0, spinsUsed: 0 }],
    ['an unknown warning code', SpinConfirmUploadDto, { acceptWarnings: ['ALL'] }],
  ];
  it.each(BAD)('refuses %s', async (_n, dto, body) => {
    await expect(parse(dto, body)).rejects.toMatchObject({ status: 400 });
  });

  it('keeps real zeros and nulls, and converts multipart and query text', async () => {
    expect(await parse(CreateSpinRuleDto, { zoneName: 'N', winChanceBp: 0, cap: 0 })).toMatchObject({ winChanceBp: 0, cap: 0 });
    expect(await parse(UpdateSpinEntryDto, { version: 0, winChanceBp: null, email: ' ' })).toMatchObject({ winChanceBp: null, email: null });
    expect(await parse(SpinCampaignImageDto, { version: '3', slot: 'logo' })).toMatchObject({ version: 3 });
    expect(await parse(SpinEntryListQueryDto, { page: '2', linked: 'false' }, 'query')).toMatchObject({ page: 2, linked: 'false' });
    const patch = await parse(UpdateSpinCampaignDto, { version: 1, templates: { otp: 'x' } });
    expect(Object.entries(patch).filter(([, v]) => v !== undefined)).toEqual([['version', 1], ['templates', { otp: 'x' }]]);
  });
});
