import { LimitedFileInterceptor, MEDIA_UPLOAD_MAX_BYTES } from '../../common/upload-limits';

/** One photo of at most 5 MB in the multipart field `panPhoto`, plus the short text fields of SpinClaimDto. */
export const PanPhotoInterceptor = LimitedFileInterceptor('panPhoto', MEDIA_UPLOAD_MAX_BYTES, {
  limits: { files: 1, fields: 12, fieldSize: 8 * 1024 },
});
