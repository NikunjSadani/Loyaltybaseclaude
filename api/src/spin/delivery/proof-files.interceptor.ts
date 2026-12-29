import { BadRequestException, CallHandler, ExecutionContext, Injectable, NestInterceptor, PayloadTooLargeException } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Observable } from 'rxjs';
import { fileTooLargeMessage, MEDIA_UPLOAD_MAX_BYTES } from '../../common/upload-limits';

export const PROOF_MAX_FILES = 3;

// +1: multer refuses a file that REACHES the limit.
const Inner = FilesInterceptor('proof', PROOF_MAX_FILES, { limits: { fileSize: MEDIA_UPLOAD_MAX_BYTES + 1, files: PROOF_MAX_FILES, fields: 8, fieldSize: 8 * 1024 } });

/** Up to three files of at most 5 MB each in the multipart field `proof`. */
@Injectable()
export class ProofFilesInterceptor implements NestInterceptor {
  private readonly inner: NestInterceptor = new (Inner as unknown as new () => NestInterceptor)();

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    try {
      return (await this.inner.intercept(context, next)) as Observable<unknown>;
    } catch (e) {
      if (e instanceof PayloadTooLargeException) throw new PayloadTooLargeException(fileTooLargeMessage(MEDIA_UPLOAD_MAX_BYTES));
      if (e instanceof BadRequestException && /too many files|unexpected field/i.test(e.message)) throw new BadRequestException(`Upload at most ${PROOF_MAX_FILES} proof files.`);
      throw e;
    }
  }
}
