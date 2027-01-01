/**
 * ApproveCaptureDto / PhotoReviewDto / SetVisibilityConfigDto override fields under the PRODUCTION global
 * ValidationPipe (whitelist + forbidNonWhitelisted + transform + enableImplicitConversion — main.ts). Today's FE sends
 * `{}` to approve; that must stay valid. The implicit conversion would turn the string "false" into true, so the
 * override flags take the RAW value and accept only a real boolean (audit #6).
 */
import { ValidationPipe } from '@nestjs/common';
import { ApproveCaptureDto, PhotoReviewDto } from './visibility-capture.dto';
import { SetVisibilityConfigDto } from './visibility-admin.dto';

const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
});
const run = (value: unknown, metatype: new () => object = ApproveCaptureDto) =>
  pipe.transform(value, { type: 'body', metatype });

describe('ApproveCaptureDto', () => {
  it("accepts today's empty body", async () => {
    await expect(run({})).resolves.toEqual({});
  });

  it('accepts the override flag + the full view (version, updatedAt, rejected ids)', async () => {
    await expect(
      run({ overrideRejected: true, expectedVersion: 3, expectedUpdatedAt: '2026-01-05T10:00:00.000Z', expectedRejectedFieldIds: ['a'] }),
    ).resolves.toMatchObject({ overrideRejected: true, expectedVersion: 3, expectedRejectedFieldIds: ['a'] });
  });

  it('audit #6: the STRING "false" / "true" / 1 are refused — never coerced to true', async () => {
    for (const v of ['false', 'true', 1, 'yes']) {
      await expect(run({ overrideRejected: v })).rejects.toThrow();
    }
  });

  it('refuses a bad version, non-array ids, and unknown keys', async () => {
    await expect(run({ overrideRejected: true, expectedVersion: 0 })).rejects.toThrow();
    await expect(run({ expectedRejectedFieldIds: 'a' })).rejects.toThrow();
    await expect(run({ force: true })).rejects.toThrow();
  });
});

describe('PhotoReviewDto view fields', () => {
  it('accepts the optional view on a per-photo decision', async () => {
    await expect(
      run({ fieldId: 'f', decision: 'APPROVED', expectedVersion: 2, expectedUpdatedAt: 'x', expectedRejectedFieldIds: ['f'] }, PhotoReviewDto),
    ).resolves.toMatchObject({ fieldId: 'f', expectedVersion: 2 });
    await expect(run({ fieldId: 'f', decision: 'APPROVED' }, PhotoReviewDto)).resolves.toMatchObject({ fieldId: 'f' });
  });
});

describe('SetVisibilityConfigDto.allowApproveOverride', () => {
  const base = { outletScope: [], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 } };
  it('accepts a real boolean and an absent key', async () => {
    await expect(run({ ...base, allowApproveOverride: false }, SetVisibilityConfigDto)).resolves.toMatchObject({ allowApproveOverride: false });
    // Absent stays undefined (the service treats undefined as "absent → keep the stored value").
    expect(((await run(base, SetVisibilityConfigDto)) as { allowApproveOverride?: unknown }).allowApproveOverride).toBeUndefined();
  });
  it('refuses the string "false" (the implicit conversion would make it true)', async () => {
    await expect(run({ ...base, allowApproveOverride: 'false' }, SetVisibilityConfigDto)).rejects.toThrow();
  });
});

describe('SetVisibilityConfigDto.overrideGraceDays (owner 2027-01-01)', () => {
  const base = { outletScope: [], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 } };
  it('accepts integers 0–10 and an absent key', async () => {
    for (const g of [0, 1, 3, 10]) {
      await expect(run({ ...base, overrideGraceDays: g }, SetVisibilityConfigDto)).resolves.toMatchObject({ overrideGraceDays: g });
    }
    expect(((await run(base, SetVisibilityConfigDto)) as { overrideGraceDays?: unknown }).overrideGraceDays).toBeUndefined();
  });
  it('refuses out-of-range, fractional, string and boolean values', async () => {
    for (const g of [-1, 11, 2.5, '3', true]) {
      await expect(run({ ...base, overrideGraceDays: g }, SetVisibilityConfigDto)).rejects.toThrow();
    }
  });
});
