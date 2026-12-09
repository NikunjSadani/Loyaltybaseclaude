/**
 * One-screen redeem (2026-12-09): `details.field` over real HTTP — the global ValidationPipe exactly as main.ts sets it
 * up, the global AllExceptionsFilter envelope, and the redeem handlers' RedeemFieldErrorInterceptor.
 */
import { ConflictException, ForbiddenException, INestApplication, UnprocessableEntityException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchRedeemController } from './scratch-redeem.controller';
import { ScratchRedeemService } from './scratch-redeem.service';
import { fieldError } from './redeem-field-errors';

describe('redeem endpoints — details.field over HTTP', () => {
  let app: INestApplication;
  const svc = { redeem: jest.fn(), sendOtp: jest.fn(), quote: jest.fn(), verifyOtp: jest.fn() };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [ScratchRedeemController],
      providers: [{ provide: ScratchRedeemService, useValue: svc }],
    })
      .overrideGuard(ScratchFeatureGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.use((req: { user?: unknown }, _res: unknown, next: () => void) => {
      req.user = { sub: 'u-rep', role: 'SALES_ISR', clientId: 'pladis' };
      next();
    });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });
  afterAll(() => app.close());

  const body = { idempotencyKey: 'key-12345678', outletCode: '123456', mobile: '9876543210', cumulativeCases: '12', otp: '424242' };

  it('the new `otp` field is accepted by the DTO (forbidNonWhitelisted) and reaches the service', async () => {
    svc.redeem.mockResolvedValueOnce({ replayed: false });
    const r = await request(app.getHttpServer()).post('/scratch/campaigns/c1/redeem').send(body);
    expect(r.status).toBe(200);
    expect(svc.redeem.mock.calls[0][2]).toMatchObject({ otp: '424242' });
  });

  it('a body-validation error carries the field of the bad property', async () => {
    const r = await request(app.getHttpServer()).post('/scratch/campaigns/c1/redeem').send({ ...body, mobile: undefined });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ success: false, error: expect.stringMatching(/^mobile must be/), details: { field: 'mobile' } });
    const c = await request(app.getHttpServer()).post('/scratch/campaigns/c1/redeem/quote').send({ outletCode: '1', mobile: '1' });
    expect(c.status).toBe(400);
    expect(c.body.details).toEqual({ field: 'cases' });
  });

  it('a service refusal keeps its message and its field; one without a field gets field null; other details kept', async () => {
    svc.redeem.mockRejectedValueOnce(fieldError(UnprocessableEntityException, 'Wrong OTP. 2 attempt(s) left.', 'otp'));
    let r = await request(app.getHttpServer()).post('/scratch/campaigns/c1/redeem').send(body);
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ success: false, error: 'Wrong OTP. 2 attempt(s) left.', details: { field: 'otp' } });

    svc.redeem.mockRejectedValueOnce(new ConflictException('Some of your Silver cards are being moved right now.'));
    r = await request(app.getHttpServer()).post('/scratch/campaigns/c1/redeem').send(body);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ success: false, error: 'Some of your Silver cards are being moved right now.', details: { field: null } });

    svc.sendOtp.mockRejectedValueOnce(new ConflictException({ message: 'Pool empty.', details: { clubId: 'k1' } }));
    r = await request(app.getHttpServer()).post('/scratch/campaigns/c1/redeem/send-otp').send({ outletCode: '123456', mobile: '9876543210' });
    expect(r.body).toEqual({ success: false, error: 'Pool empty.', details: { clubId: 'k1', field: null } });

    // Not a 400 / 409 / 422 ⇒ the envelope is exactly as before.
    svc.verifyOtp.mockRejectedValueOnce(new ForbiddenException('Only sales team members holding cards can redeem to outlets.'));
    r = await request(app.getHttpServer()).post('/scratch/campaigns/c1/redeem/verify-otp').send({ outletCode: '123456', mobile: '9876543210', otp: '123456' });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ success: false, error: 'Only sales team members holding cards can redeem to outlets.' });
  });
});
