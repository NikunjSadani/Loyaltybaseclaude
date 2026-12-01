import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { Msg91Service } from '../../notifications/msg91.service';
import { ScratchRedeemModule } from './scratch-redeem.module';
import { ScratchRedeemService } from './scratch-redeem.service';
import { ScratchMessengerService } from './scratch-messenger.service';
import { ScratchRedeemController, ScratchRedeemMiscController } from './scratch-redeem.controller';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';

/** Stand-ins for the app's @Global() Prisma + Notifications modules — proves the W5 module wires up (DI). */
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: NotificationsService, useValue: {} },
    { provide: Msg91Service, useValue: {} },
  ],
  exports: [PrismaService, NotificationsService, Msg91Service],
})
class FakeGlobals {}

describe('ScratchRedeemModule', () => {
  it('resolves its providers and controllers', async () => {
    const mod = await Test.createTestingModule({ imports: [FakeGlobals, ScratchRedeemModule] }).compile();
    expect(mod.get(ScratchRedeemService)).toBeInstanceOf(ScratchRedeemService);
    expect(mod.get(ScratchMessengerService)).toBeInstanceOf(ScratchMessengerService);
    expect(mod.get(ScratchRedeemController)).toBeDefined();
    await mod.close();
  });

  it('role matrix: redeem steps SALES only; resend adds HO + Gifsy; rotate is Gifsy; no route admits MIS or GIFSY_STAFF', () => {
    const roles = (proto: object, name: string): string[] => Reflect.getMetadata(ROLES_KEY, (proto as Record<string, object>)[name]) ?? [];
    const sales = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];
    for (const m of ['sendOtp', 'verifyOtp', 'quote', 'redeem', 'mine']) expect(roles(ScratchRedeemController.prototype, m)).toEqual(sales);
    expect(roles(ScratchRedeemController.prototype, 'rotateLink')).toEqual(['GIFSY_ADMIN']);
    expect(roles(ScratchRedeemMiscController.prototype, 'campaigns')).toEqual(sales);
    expect(roles(ScratchRedeemMiscController.prototype, 'resend')).toEqual([...sales, 'CLIENT_ADMIN', 'GIFSY_ADMIN']);
    for (const [proto, names] of [
      [ScratchRedeemController.prototype, ['sendOtp', 'verifyOtp', 'quote', 'redeem', 'mine', 'rotateLink']],
      [ScratchRedeemMiscController.prototype, ['campaigns', 'resend']],
    ] as const) {
      for (const n of names) {
        expect(roles(proto, n)).not.toContain('MIS_USER');
        expect(roles(proto, n)).not.toContain('GIFSY_STAFF');
      }
    }
  });
});
