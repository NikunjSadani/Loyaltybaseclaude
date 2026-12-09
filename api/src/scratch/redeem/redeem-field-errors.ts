import { CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor } from '@nestjs/common';
import { catchError, Observable, throwError } from 'rxjs';

/**
 * One-screen redeem (owner 2026-12-09): every 400 / 409 / 422 from send-otp, verify-otp, quote and redeem carries
 * `details.field` so the form places the message next to the field it is about. `null` = not about one field (shown at
 * the top). The message texts are unchanged — only the opt-in `details` of the global exception envelope is added
 * (common/filters/all-exceptions.filter.ts: `{ success:false, error, details }`).
 */
export type RedeemField = 'outlet' | 'newOutletName' | 'newOutletBeat' | 'mobile' | 'otp' | 'cases' | 'campaign' | null;

export const REDEEM_FIELDS: readonly Exclude<RedeemField, null>[] = ['outlet', 'newOutletName', 'newOutletBeat', 'mobile', 'otp', 'cases', 'campaign'];

type ExceptionCtor<T extends HttpException> = new (body: Record<string, unknown>) => T;

/** `new Ctor(message)` with `details.field` (plus any extra details). The message is the existing text, unchanged. */
export function fieldError<T extends HttpException>(Ctor: ExceptionCtor<T>, message: string, field: RedeemField, extra: Record<string, unknown> = {}): T {
  return new Ctor({ message, details: { ...extra, field } });
}

/** The status-code form (429 lockout of the OTP box). */
export function fieldHttpError(message: string, status: number, field: RedeemField): HttpException {
  return new HttpException({ message, details: { field } }, status);
}

/** Request-body property → the form field it is shown next to (for the global ValidationPipe's messages). */
const PROPERTY_FIELD: Array<[RegExp, Exclude<RedeemField, null>]> = [
  [/^(outletCode|outletId)\b/, 'outlet'],
  [/^(newOutletName|outletName)\b/, 'newOutletName'],
  [/^newOutletBeat\b/, 'newOutletBeat'],
  [/^mobile\b/, 'mobile'],
  [/^(otp|otpRef)\b/, 'otp'],
  [/^Enter the OTP\b/, 'otp'],
  [/^cumulativeCases\b/, 'cases'],
];

/** The field of a ValidationPipe message ("mobile must be a string"), or null. */
export function fieldOfValidationMessage(msg: unknown): RedeemField {
  const first = Array.isArray(msg) ? msg[0] : msg;
  if (typeof first !== 'string') return null;
  for (const [re, field] of PROPERTY_FIELD) if (re.test(first)) return field;
  return null;
}

const FIELD_STATUSES = new Set([400, 409, 422]);

/**
 * Scratch redeem endpoints only (applied with @UseInterceptors on those handlers — not global): a 400 / 409 / 422 that
 * does not carry `details.field` yet gets one — from the ValidationPipe property name when it is a body-validation
 * error, else `null`. Existing `details` and the message are kept exactly.
 */
@Injectable()
export class RedeemFieldErrorInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(catchError((e: unknown) => throwError(() => withFieldDefault(e))));
  }
}

export function withFieldDefault(e: unknown): unknown {
  if (!(e instanceof HttpException) || !FIELD_STATUSES.has(e.getStatus())) return e;
  const body = e.getResponse();
  const obj: Record<string, unknown> = typeof body === 'string' ? { message: body } : { ...(body as Record<string, unknown>) };
  const details = obj.details && typeof obj.details === 'object' && !Array.isArray(obj.details) ? (obj.details as Record<string, unknown>) : {};
  if ('field' in details) return e;
  const out = new HttpException({ ...obj, details: { ...details, field: fieldOfValidationMessage(obj.message) } }, e.getStatus());
  out.stack = e.stack;
  return out;
}
