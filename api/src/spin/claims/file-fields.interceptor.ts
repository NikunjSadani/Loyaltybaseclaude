import { CallHandler, ExecutionContext, Injectable, mixin, NestInterceptor, PayloadTooLargeException, Type } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import type { Observable } from 'rxjs';
import { fileTooLargeMessage, MEDIA_UPLOAD_MAX_BYTES } from '../../common/upload-limits';

/** LimitedFileInterceptor for forms with more than one file: at most 5 MB each, and a clear 413. `fields` = files per field name. */
export function ClaimFilesInterceptor(fields: Record<string, number>): Type<NestInterceptor> {
  const files = Object.values(fields).reduce((a, b) => a + b, 0);
  const Inner = FileFieldsInterceptor(
    Object.entries(fields).map(([name, maxCount]) => ({ name, maxCount })),
    // +1: multer refuses a file that REACHES its limit.
    { limits: { fileSize: MEDIA_UPLOAD_MAX_BYTES + 1, files, fields: 15, fieldSize: 8 * 1024 } },
  );

  @Injectable()
  class ClaimFilesMixin implements NestInterceptor {
    private readonly inner: NestInterceptor = new (Inner as unknown as new () => NestInterceptor)();

    async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
      try {
        return (await this.inner.intercept(context, next)) as Observable<unknown>;
      } catch (e) {
        if (e instanceof PayloadTooLargeException) throw new PayloadTooLargeException(fileTooLargeMessage(MEDIA_UPLOAD_MAX_BYTES));
        throw e;
      }
    }
  }
  return mixin(ClaimFilesMixin);
}
