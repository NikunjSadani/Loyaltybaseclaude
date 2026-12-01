import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  PayloadTooLargeException,
  mixin,
  Type,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Observable } from 'rxjs';
import { POD_MAX_BYTES } from './pod.helpers';

/** ONE file per request: multer buffers the whole body, so this bounds an upload to ~10 MB of memory. */
const FILES_PER_REQUEST = 1;

/**
 * Multipart `files` (exactly ONE per request; the order's 5-file cap is enforced by the service) with MULTER-enforced limits, so an oversize body is cut off while it streams instead of
 * being buffered whole (the LimitedFileInterceptor rule, for a multi-file field). Errors are re-worded for people:
 * 413 "larger than 10 MB" / 400 "at most 5 files". The service re-checks size + sniffs every file regardless.
 */
export function PodFilesInterceptor(): Type<NestInterceptor> {
  const Inner = FilesInterceptor('files', FILES_PER_REQUEST, {
    // busboy flags the limit when the count REACHES fileSize → +1 keeps "exactly 10 MB" allowed.
    limits: { fileSize: POD_MAX_BYTES + 1, files: FILES_PER_REQUEST, fields: 5, parts: FILES_PER_REQUEST + 5 },
  });

  @Injectable()
  class PodFilesMixin implements NestInterceptor {
    private readonly inner: NestInterceptor = new (Inner as unknown as new () => NestInterceptor)();

    async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
      try {
        return (await this.inner.intercept(context, next)) as Observable<unknown>;
      } catch (e) {
        if (e instanceof PayloadTooLargeException) {
          throw new PayloadTooLargeException('A file is larger than 10 MB — nothing was uploaded. Upload a smaller file.');
        }
        if (e instanceof BadRequestException && /too many|unexpected field/i.test(e.message)) {
          throw new BadRequestException('Upload one file at a time, in the "files" field.');
        }
        throw e;
      }
    }
  }
  return mixin(PodFilesMixin);
}
