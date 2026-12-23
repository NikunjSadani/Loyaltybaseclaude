/**
 * ApproveCaptureDto — POST /captures/:id/approve body under the global ValidationPipe
 * (whitelist + forbidNonWhitelisted + transform). Today's FE sends `{}`; that must stay valid.
 */
import { ValidationPipe } from '@nestjs/common';
import { ApproveCaptureDto } from './visibility-capture.dto';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const run = (value: unknown) => pipe.transform(value, { type: 'body', metatype: ApproveCaptureDto });

describe('ApproveCaptureDto', () => {
  it("accepts today's empty body", async () => {
    await expect(run({})).resolves.toEqual({});
  });

  it('accepts the override flag + expected version', async () => {
    await expect(run({ overrideRejected: true, expectedVersion: 3 })).resolves.toMatchObject({
      overrideRejected: true,
      expectedVersion: 3,
    });
  });

  it('refuses a non-boolean flag, a bad version, and unknown keys', async () => {
    await expect(run({ overrideRejected: 'yes' })).rejects.toThrow();
    await expect(run({ overrideRejected: true, expectedVersion: 0 })).rejects.toThrow();
    await expect(run({ force: true })).rejects.toThrow();
  });
});
