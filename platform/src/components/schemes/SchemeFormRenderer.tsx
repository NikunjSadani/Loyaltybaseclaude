'use client';

/**
 * SchemeFormRenderer — the SHARED enrollment form renderer for the Scheme
 * Data-Collection feature. The outlet portal (2C) and the sales app (2D) both
 * render this exact component; it owns field rendering, client-side validation
 * (mirroring the backend), media/GPS/OTP capture, and the enroll submit.
 *
 * Renders every §13.1 field type:
 *   TEXT · EMAIL · NUMBER · DATE · TEXTAREA · DROPDOWN · MULTI_SELECT · TOGGLE ·
 *   SECTION · DATA_DISPLAY · CALCULATED · LOOKUP · SIGNATURE · CAMERA · DOCUMENT ·
 *   IMAGE · UPI_QR_SCAN · GPS_POINT · PHONE_OTP
 *
 * Contract (implemented EXACTLY so 2C/2D can code against it):
 *   props {
 *     schema; initialValues?; prefill?;
 *     context: { schemeId; mode; outletApproved; ownerPhoneMasked?; activePartnerId?;
 *                targetSchemeOutletId?; targetOutletRef? };   // last two: see NOTE
 *     onSubmitted(result); onError?(msg);
 *   }
 *
 * NOTE (flagged to the orchestrator): the given contract omits an enroll TARGET,
 * but both SELF (frozen/EXCEL roster) and SALES enroll require one. `context` is
 * therefore extended with OPTIONAL `targetSchemeOutletId` / `targetOutletRef` —
 * additive, non-breaking (SELF live-rule may omit both). See the return report.
 *
 * ACTIVE PARTNER: `context.activePartnerId` is informational only — the backend
 * resolves the active partner from the httpOnly cookie the proxy injects; the FE
 * cannot set that header.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Calculator, Camera, CheckCircle, Eye, FileText, Lock, MapPin,
  Loader2, QrCode, ShieldCheck, Upload, X,
} from 'lucide-react';
import { schemeApi, type EnrollInput, type EnrollResult } from '@/lib/schemes';
import { parseUpiFromQr } from '@/lib/upi-utils';
import { CameraErrorPanel } from '@/components/camera/CameraErrorPanel';
import { classifyCameraError, hasCameraApi, markCameraUserAction, type CameraErrorKind } from '@/lib/camera-guide';
import {
  DISPLAY_ONLY_FIELD_TYPES,
  PREFILLABLE_VALUE_FIELD_TYPES,
  evaluateFormula,
  isFieldRequired,
  isFieldVisible,
  orderedFields,
  readMediaValue,
  resolveLookup,
  validateSchemeValues,
  type EnrollmentFormSchema,
  type FormField,
  type GpsCapture,
} from '@/lib/scheme-types';

// ─────────────────────────────────────────────────────────────────────────────
// Props contract
// ─────────────────────────────────────────────────────────────────────────────

export interface SchemeFormContext {
  schemeId: string;
  mode: 'SELF' | 'SALES';
  /** KYC-approved matched outlet → PHONE_OTP is pinned+locked to the owner's number (D16). */
  outletApproved: boolean;
  /** Masked owner number shown next to a pinned PHONE_OTP field (e.g. "••••1234"). */
  ownerPhoneMasked?: string;
  /** Informational only — active partner is server-resolved from the cookie. */
  activePartnerId?: string;
  /** Enroll target — an existing roster row (Excel/frozen/prior lazy row). */
  targetSchemeOutletId?: string;
  /** Enroll target — a live-rule outlet id to lazily add + enroll (SALES matched outlet). */
  targetOutletRef?: string;
}

export interface SchemeFormRendererProps {
  schema: EnrollmentFormSchema;
  initialValues?: Record<string, unknown>;
  /** Excel/roster prefill, keyed by field id and/or the field's `prefillKey`. */
  prefill?: Record<string, unknown>;
  context: SchemeFormContext;
  onSubmitted: (result: EnrollResult) => void;
  onError?: (msg: string) => void;
  /**
   * Preview / dry-run mode (default false). When true the form renders and behaves EXACTLY
   * as the real thing — field rendering, conditional visible/required logic, validation, the
   * live UPI scanner + camera/photo/signature/GPS capture UI — but EVERY side-effecting
   * backend call is gated: no enroll POST, no media upload (a synthetic `preview://…` key is
   * used instead), and the PHONE_OTP step is auto-satisfied. Existing sales/partner callers
   * omit it, so their behaviour is byte-identical.
   */
  previewMode?: boolean;
  /**
   * Optional — called with the collected would-submit `formValues` when a PREVIEW submit
   * passes validation (in place of the enroll POST). The builder may ignore it; the inline
   * preview-result panel is shown regardless.
   */
  onPreviewSubmit?: (formValues: Record<string, unknown>) => void;
}

// ─────────────────────────────────────────────────────────────────────────────
// Style tokens (match the existing partner renderer)
// ─────────────────────────────────────────────────────────────────────────────

const inputCls =
  'w-full border border-gray-200 rounded-xl px-3 py-2.5 text-sm ' +
  'focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 ' +
  'focus:border-[var(--brand-primary)] bg-white disabled:bg-gray-50 disabled:text-gray-400';
const labelCls = 'text-xs font-medium text-gray-700 block mb-1';
const helpCls = 'text-[11px] text-gray-400 mt-0.5';

function RequiredStar({ show }: { show: boolean }) {
  return show ? <span className="text-red-500 ml-0.5">*</span> : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Initial value resolution
// ─────────────────────────────────────────────────────────────────────────────

function resolveInitialValues(
  schema: EnrollmentFormSchema,
  initialValues: Record<string, unknown> | undefined,
  prefill: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(initialValues ?? {}) };
  if (!prefill) return out;
  for (const f of schema.fields) {
    if (out[f.id] !== undefined) continue;
    // Only inject a prefill string into a VALUE field. A media (stored object key),
    // GPS fix, signature, CALCULATED, LOOKUP, SECTION or DATA_DISPLAY field must never
    // receive a raw prefill string — it would corrupt that field's value shape.
    if (!PREFILLABLE_VALUE_FIELD_TYPES.has(f.type)) continue;
    // Dual-source resolution (D13 + outletField): the field-id-keyed value wins, then the
    // matched-outlet master field (`outletField`), then the Excel column (`prefillKey`).
    if (prefill[f.id] !== undefined) out[f.id] = prefill[f.id];
    else if (f.outletField && prefill[f.outletField] !== undefined) out[f.id] = prefill[f.outletField];
    else if (f.prefillKey && prefill[f.prefillKey] !== undefined) out[f.id] = prefill[f.prefillKey];
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main component
// ─────────────────────────────────────────────────────────────────────────────

export function SchemeFormRenderer({
  schema,
  initialValues,
  prefill,
  context,
  onSubmitted,
  onError,
  previewMode = false,
  onPreviewSubmit,
}: SchemeFormRendererProps) {
  const { schemeId, mode, outletApproved, ownerPhoneMasked } = context;

  const [values, setValues] = useState<Record<string, unknown>>(() =>
    resolveInitialValues(schema, initialValues, prefill),
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<string[]>([]);
  // ENR-L2: highlight EVERY invalid field on a multi-error submit (not just the first).
  // Holds the ids of all fields the last failed submit flagged; the view still scrolls to
  // the first one.
  const [errorFieldIds, setErrorFieldIds] = useState<Set<string>>(() => new Set());
  const [uploading, setUploading] = useState<Record<string, boolean>>({});
  // ENR-M2: per-field upload error, keyed by field id. An upload failure surfaces on the
  // failing field (in addition to the global summary) so the rep knows WHICH field failed
  // and can retry that field's upload.
  const [uploadErrors, setUploadErrors] = useState<Record<string, string>>({});
  const [otpVerified, setOtpVerified] = useState(false);
  // Preview/dry-run: the collected formValues a PREVIEW submit WOULD have POSTed. Non-null
  // only in previewMode after a passing submit — drives the inline "would submit" panel.
  const [previewResult, setPreviewResult] = useState<Record<string, unknown> | null>(null);
  // SIG-2: signature fields that have strokes but whose PNG hasn't been saved/uploaded
  // yet. Tracked so Submit can block (with a clear message) instead of silently dropping
  // a signature the rep drew but never tapped "Save signature" for.
  const [unsavedSignatures, setUnsavedSignatures] = useState<Record<string, boolean>>({});

  const fields = useMemo(() => orderedFields(schema), [schema]);

  const setValue = useCallback((id: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [id]: value }));
  }, []);

  const setSignatureUnsaved = useCallback((id: string, v: boolean) => {
    setUnsavedSignatures((prev) => (Boolean(prev[id]) === v ? prev : { ...prev, [id]: v }));
  }, []);

  // ENR-M1: true while ANY field's media upload is in flight → Submit is blocked.
  const anyUploading = useMemo(() => Object.values(uploading).some(Boolean), [uploading]);

  const reportError = useCallback(
    (msg: string) => {
      setSubmitError(msg);
      onError?.(msg);
    },
    [onError],
  );

  // ── Media upload (CAMERA / DOCUMENT / IMAGE / SIGNATURE) ────────────────────
  // Returns the uploaded object key (null on failure) so a geotag caller can attach a
  // per-photo GPS fix and store `{ key, geo }` itself. By default it also stores the bare
  // key string into the field value (unchanged behaviour for every non-geotag caller);
  // pass `{ store: false }` to suppress that and take ownership of the stored shape.
  const uploadFile = useCallback(
    async (
      fieldId: string,
      file: File | Blob,
      filename?: string,
      opts?: { store?: boolean },
    ): Promise<string | null> => {
      setUploading((u) => ({ ...u, [fieldId]: true }));
      // ENR-M2: clear any stale per-field error the moment a fresh attempt starts.
      setUploadErrors((m) => {
        if (m[fieldId] === undefined) return m;
        const next = { ...m };
        delete next[fieldId];
        return next;
      });
      try {
        // Preview/dry-run: NEVER touch the bucket. Resolve to a synthetic key so the field
        // shows its "Captured"/confirmed state and the flow stays testable end-to-end.
        if (previewMode) {
          const name = filename ?? (file instanceof File ? file.name : 'capture');
          const key = `preview://${name}`;
          if (opts?.store !== false) setValue(fieldId, key);
          return key;
        }
        const res = await schemeApi.uploadMedia(schemeId, file, filename);
        if (res.success) {
          if (opts?.store !== false) setValue(fieldId, res.data.key);
          return res.data.key;
        }
        // ENR-M2: tie the failure to THIS field so the rep sees which upload failed and can
        // retry it — keep the global summary too (reportError).
        setUploadErrors((m) => ({ ...m, [fieldId]: res.error }));
        reportError(res.error);
        return null;
      } finally {
        // Reset in finally so a throw/reject can never leave Submit stuck disabled (ENR-M1).
        setUploading((u) => ({ ...u, [fieldId]: false }));
      }
    },
    [schemeId, setValue, reportError, previewMode],
  );

  // ── PHONE-OTP consent sub-flow (D16) ────────────────────────────────────────
  const phoneOtpField = useMemo(
    () => fields.find((f) => f.type === 'PHONE_OTP') ?? null,
    [fields],
  );

  const otpRequired = Boolean(
    schema.requireOtp || (phoneOtpField && phoneOtpField.otpRequired),
  );

  const subject = useMemo(
    () => ({
      enrollmentMode: mode,
      targetSchemeOutletId: context.targetSchemeOutletId,
      targetOutletRef: context.targetOutletRef,
    }),
    [mode, context.targetSchemeOutletId, context.targetOutletRef],
  );

  // ── GPS capture ─────────────────────────────────────────────────────────────
  const captureGps = useCallback((): Promise<GpsCapture | null> => {
    return new Promise((resolve) => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        resolve(null);
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) =>
          resolve({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy),
            capturedAt: new Date().toISOString(),
          }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 10_000 },
      );
    });
  }, []);

  // ── Submit ──────────────────────────────────────────────────────────────────
  const handleSubmit = useCallback(async () => {
    setSubmitError(null);
    setFieldErrors([]);
    setErrorFieldIds(new Set());
    setPreviewResult(null);

    // ENR-M1: never submit while a media/camera/signature upload is still in flight — the
    // file could be dropped or a just-captured field wrongly read as empty. The button is
    // also disabled on `anyUploading`; this guards a programmatic / racy invocation.
    if (Object.values(uploading).some(Boolean)) return;

    // 1) capture GPS at submit. Two triggers land a single fix into empty GPS fields:
    //    - a field whose own captureTrigger === 'ON_SUBMIT', and
    //    - the top-level schema.captureGpsOnSubmit flag, which fills EVERY empty
    //      GPS_POINT field (not just ON_SUBMIT ones) — otherwise the flag is a no-op
    //      for MANUAL/ON_PHOTO fields the filler left blank (B-MED-1).
    const working: Record<string, unknown> = { ...values };
    const allGps = fields.filter((f) => f.type === 'GPS_POINT');
    const gpsToFill = schema.captureGpsOnSubmit
      ? allGps
      : allGps.filter((f) => (f.captureTrigger ?? 'MANUAL') === 'ON_SUBMIT');
    if (gpsToFill.length > 0) {
      const fix = await captureGps();
      if (fix) {
        for (const f of gpsToFill) if (working[f.id] == null) working[f.id] = fix;
      }
    }

    // SIG-2: a signature that was drawn but never saved would be silently lost here (its
    // value is still empty). Block Submit with a clear, field-pointed message so the rep
    // taps "Save signature" first — a drawn signature can never vanish without being told.
    const pendingSig = fields.find(
      (f) => f.type === 'SIGNATURE' && isFieldVisible(f, working) && unsavedSignatures[f.id],
    );
    if (pendingSig) {
      const msg = `Tap "Save signature" to save "${pendingSig.label}" before submitting.`;
      setFieldErrors([msg]);
      onError?.(msg);
      setErrorFieldIds(new Set([pendingSig.id]));
      if (typeof document !== 'undefined') {
        requestAnimationFrame(() =>
          document
            .getElementById(pendingSig.id)
            ?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
        );
      }
      return;
    }

    // 2) client-side validation (mirrors backend)
    const errs = validateSchemeValues(schema, working);
    // Preview/dry-run auto-satisfies the OTP step (no real send/verify) so it never blocks
    // a preview; the real flow still enforces it.
    if (otpRequired && !otpVerified && !previewMode) {
      errs.push('Verify the phone OTP before submitting.');
    }
    if (errs.length > 0) {
      setFieldErrors(errs);
      onError?.(errs[0]);
      // ENR-L2: resolve EVERY error to a field id so all invalid fields get an attention ring
      // (not only the first). Field-level messages embed the field label in quotes
      // ("<label>" is required.) — map each back to a rendered field id.
      const invalidIds = new Set<string>();
      for (const e of errs) {
        const mm = /"([^"]+)"/.exec(e);
        const f = mm ? fields.find((ff) => ff.label === mm[1]) : undefined;
        if (f) invalidIds.add(f.id);
      }
      // ENR-M3: the OTP "not verified" message carries no quoted label, so it resolves to no
      // field above. Fall back to the PHONE_OTP field so that error also highlights.
      if (otpRequired && !otpVerified && !previewMode && phoneOtpField) invalidIds.add(phoneOtpField.id);
      setErrorFieldIds(invalidIds);
      // Scroll to the FIRST invalid field (from the first error message).
      const m = /"([^"]+)"/.exec(errs[0]);
      const firstField = m ? fields.find((f) => f.label === m[1]) : undefined;
      const targetId = firstField?.id ?? (otpRequired && !otpVerified && !previewMode ? phoneOtpField?.id ?? null : null);
      if (targetId && typeof document !== 'undefined') {
        requestAnimationFrame(() =>
          document
            .getElementById(targetId)
            ?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
        );
      }
      return;
    }

    // 3) build the enroll payload (drop display/section fields; server owns CALCULATED/LOOKUP).
    //    Skip fields hidden by a `visibleWhen` clause so a stale value from a now-hidden
    //    field is never submitted — mirrors the validator, which also skips invisible
    //    fields (B-MED-2).
    const formValues: Record<string, unknown> = {};
    for (const f of fields) {
      if (DISPLAY_ONLY_FIELD_TYPES.has(f.type)) continue;
      if (!isFieldVisible(f, working)) continue;
      const v = working[f.id];
      if (v !== undefined) formValues[f.id] = v;
    }

    // Preview/dry-run: validation passed — surface the would-submit values and STOP. No
    // enroll POST is ever made in previewMode.
    if (previewMode) {
      setPreviewResult(formValues);
      onPreviewSubmit?.(formValues);
      return;
    }

    const payload: EnrollInput = {
      enrollmentMode: mode,
      targetSchemeOutletId: context.targetSchemeOutletId,
      targetOutletRef: context.targetOutletRef,
      formValues,
    };
    // The editable-field typed mobile (ignored for a pinned/approved outlet, and for a
    // LOCKED phone field — the backend authoritatively OTPs the roster-prefilled number,
    // so we must not let a client value override it).
    if (phoneOtpField && !outletApproved && !phoneOtpField.locked) {
      const m = working[phoneOtpField.id];
      if (typeof m === 'string' && m) payload.mobile = m;
    }

    setSubmitting(true);
    const res = await schemeApi.enroll(schemeId, payload);
    setSubmitting(false);

    if (res.success) {
      onSubmitted(res.data);
    } else {
      reportError(res.error);
    }
  }, [
    values, fields, schema, otpRequired, otpVerified, mode, context, phoneOtpField,
    outletApproved, schemeId, captureGps, onSubmitted, onError, reportError,
    uploading, unsavedSignatures, previewMode, onPreviewSubmit,
  ]);

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">
      {fields.map((field) => {
        if (!isFieldVisible(field, values)) return null;
        return (
          <FieldRenderer
            key={field.id}
            field={field}
            values={values}
            setValue={setValue}
            prefill={prefill}
            uploading={Boolean(uploading[field.id])}
            uploadError={uploadErrors[field.id]}
            uploadFile={uploadFile}
            captureGps={captureGps}
            context={context}
            subject={subject}
            otpVerified={otpVerified}
            setOtpVerified={setOtpVerified}
            setSignatureUnsaved={setSignatureUnsaved}
            ownerPhoneMasked={ownerPhoneMasked}
            errorFieldIds={errorFieldIds}
            previewMode={previewMode}
          />
        );
      })}

      <button
        type="button"
        onClick={handleSubmit}
        disabled={submitting || anyUploading}
        className="w-full py-3 rounded-xl text-sm font-bold transition-all
          disabled:opacity-40 disabled:cursor-not-allowed
          bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)]
          active:scale-[0.98] flex items-center justify-center gap-2"
      >
        {submitting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> Submitting…
          </>
        ) : anyUploading ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> Waiting for upload to finish…
          </>
        ) : previewMode ? (
          'Test submit'
        ) : (
          'Submit'
        )}
      </button>

      {fieldErrors.length > 0 && (
        <div role="alert" className="bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 space-y-1">
          {fieldErrors.map((e, i) => (
            <p key={i} className="text-xs text-red-700 flex items-start gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
              {e}
            </p>
          ))}
        </div>
      )}

      {submitError && fieldErrors.length === 0 && (
        <div role="alert" className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
          <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
          <p className="text-xs text-red-700">{submitError}</p>
        </div>
      )}

      {/* Preview/dry-run: the values a real submit WOULD have sent — nothing was saved. */}
      {previewMode && previewResult && (
        <div
          data-testid="preview-submit-result"
          className="bg-green-50 border border-green-200 rounded-xl px-3 py-2.5 space-y-2"
        >
          <p className="text-xs font-bold text-green-800 flex items-center gap-1.5">
            <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
            Preview — would submit (nothing saved)
          </p>
          {Object.keys(previewResult).length === 0 ? (
            <p className="text-[11px] text-green-700">No values collected.</p>
          ) : (
            <dl className="space-y-1">
              {Object.entries(previewResult).map(([fid, v]) => {
                const label = fields.find((f) => f.id === fid)?.label || fid;
                const shown =
                  v === null || v === undefined || v === ''
                    ? '—'
                    : typeof v === 'object'
                      ? JSON.stringify(v)
                      : String(v);
                return (
                  <div key={fid} className="flex items-start justify-between gap-2 text-[11px]">
                    <dt className="text-green-700 font-medium shrink-0">{label}</dt>
                    <dd className="text-green-900 font-mono text-right break-all">{shown}</dd>
                  </div>
                );
              })}
            </dl>
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-field renderer
// ─────────────────────────────────────────────────────────────────────────────

interface FieldRendererProps {
  field: FormField;
  values: Record<string, unknown>;
  setValue: (id: string, v: unknown) => void;
  prefill?: Record<string, unknown>;
  uploading: boolean;
  /** ENR-M2: this field's own upload error (if its last media upload failed). */
  uploadError?: string;
  uploadFile: (
    fieldId: string,
    file: File | Blob,
    filename?: string,
    opts?: { store?: boolean },
  ) => Promise<string | null>;
  captureGps: () => Promise<GpsCapture | null>;
  context: SchemeFormContext;
  subject: { enrollmentMode: 'SELF' | 'SALES'; targetSchemeOutletId?: string; targetOutletRef?: string };
  otpVerified: boolean;
  setOtpVerified: (v: boolean) => void;
  /** SIG-2: report whether this (signature) field has drawn-but-unsaved strokes. */
  setSignatureUnsaved?: (id: string, v: boolean) => void;
  ownerPhoneMasked?: string;
  /** ENR-L2: ids of ALL fields the last failed submit flagged — each gets an attention ring
   * (the view scrolls to the first). */
  errorFieldIds?: Set<string>;
  /** Preview/dry-run — gates side-effecting calls (currently only PHONE_OTP auto-passes). */
  previewMode?: boolean;
}

/**
 * Resolve the effective prefill value for a field across the dual sources: the field-id
 * key, the matched-outlet master field (`outletField`), then the Excel column
 * (`prefillKey`). Mirrors the enroll-time resolution order (outletField beats Excel).
 */
function resolvePrefillValue(
  field: FormField,
  prefill: Record<string, unknown> | undefined,
): unknown {
  return (
    prefill?.[field.id] ??
    (field.outletField ? prefill?.[field.outletField] : undefined) ??
    (field.prefillKey ? prefill?.[field.prefillKey] : undefined)
  );
}

function FieldRenderer(props: FieldRendererProps) {
  const { field, values, setValue, prefill, errorFieldIds } = props;
  const val = values[field.id];
  const req = isFieldRequired(field, values);
  // A LOCKED field disables its input ONLY when a prefill value actually exists for it
  // (roster Excel column OR the matched-outlet master field) — matching the backend,
  // where a blank source falls back to editable and never pins (so a required locked
  // field with a blank source can't brick the form). `prefill` carries only form-bound,
  // non-empty values (server-projected).
  const prefillVal = resolvePrefillValue(field, prefill);
  const hasPrefill = prefillVal !== undefined && prefillVal !== null && prefillVal !== '';
  const locked = Boolean(field.locked) && hasPrefill;
  const highlight = Boolean(errorFieldIds?.has(field.id));

  switch (field.type) {
    // ── Structural / display ──────────────────────────────────────────────────
    case 'SECTION':
      return (
        <div className="pt-2">
          <h4 className="text-sm font-bold text-gray-800">{field.label}</h4>
          {field.helpText && <p className="text-xs text-gray-500 mt-0.5">{field.helpText}</p>}
        </div>
      );

    case 'DATA_DISPLAY': {
      const key = field.dataDisplayKey ?? field.prefillKey ?? field.label;
      const shown =
        prefill?.[field.id] ??
        (field.outletField ? prefill?.[field.outletField] : undefined) ??
        prefill?.[key] ??
        val;
      return (
        <Labeled field={field} req={false}>
          <div className="flex items-center gap-2 px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl">
            <Eye className="h-3.5 w-3.5 text-gray-400 shrink-0" />
            <span className="text-sm font-medium text-gray-700">
              {shown != null && shown !== '' ? String(shown) : '—'}
            </span>
          </div>
        </Labeled>
      );
    }

    case 'CALCULATED': {
      const result = field.formula ? evaluateFormula(field.formula, values) : null;
      return (
        <Labeled field={field} req={false}>
          <div className="flex items-center gap-2 px-3 py-2.5 bg-orange-50 border border-orange-200 rounded-xl">
            <Calculator className="h-3.5 w-3.5 text-orange-400 shrink-0" />
            <span className="text-sm font-medium text-orange-700">
              {result !== null ? result.toLocaleString() : '—'}
            </span>
          </div>
        </Labeled>
      );
    }

    case 'LOOKUP': {
      const mapped = resolveLookup(field, values);
      return (
        <Labeled field={field} req={false}>
          <div className="flex items-center gap-2 px-3 py-2.5 bg-indigo-50 border border-indigo-200 rounded-xl">
            <span className="text-sm font-medium text-indigo-700">{mapped ?? '—'}</span>
          </div>
        </Labeled>
      );
    }

    // ── Text-like ─────────────────────────────────────────────────────────────
    // NOTE: the built backend FORM_FIELD_TYPES does NOT include TEXTAREA (it is in
    // the design §13.1 prose but not the frozen enum) — so a TEXTAREA field can never
    // be authored or submitted. No case is rendered for it. Flagged in the build report.
    case 'NUMBER':
      return (
        <Labeled field={field} req={req} locked={locked} highlight={highlight}>
          <input
            id={field.id}
            type="number"
            className={inputCls}
            value={String(val ?? '')}
            disabled={locked}
            placeholder={field.placeholder}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );

    case 'EMAIL':
      return (
        <Labeled field={field} req={req} locked={locked} highlight={highlight}>
          <input
            id={field.id}
            type="email"
            inputMode="email"
            autoCapitalize="none"
            className={inputCls}
            value={String(val ?? '')}
            disabled={locked}
            placeholder={field.placeholder}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );

    case 'DATE':
      return (
        <Labeled field={field} req={req} locked={locked} highlight={highlight}>
          <input
            id={field.id}
            type="date"
            className={inputCls}
            value={String(val ?? '')}
            disabled={locked}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );

    case 'DROPDOWN':
      return (
        <Labeled field={field} req={req} locked={locked} highlight={highlight}>
          <select
            id={field.id}
            className={inputCls}
            value={String(val ?? '')}
            disabled={locked}
            onChange={(e) => setValue(field.id, e.target.value)}
          >
            <option value="">Select…</option>
            {(field.options ?? []).map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </Labeled>
      );

    case 'MULTI_SELECT': {
      const selected = Array.isArray(val) ? (val as string[]) : [];
      const toggle = (opt: string) => {
        const next = selected.includes(opt)
          ? selected.filter((o) => o !== opt)
          : [...selected, opt];
        setValue(field.id, next);
      };
      return (
        <Labeled field={field} req={req} locked={locked} highlight={highlight}>
          <div className="space-y-1.5">
            {(field.options ?? []).map((opt) => (
              <label key={opt} className="flex items-center gap-2 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={selected.includes(opt)}
                  disabled={locked}
                  onChange={() => toggle(opt)}
                  aria-label={`${field.label}: ${opt}`}
                />
                {opt}
              </label>
            ))}
          </div>
        </Labeled>
      );
    }

    case 'TOGGLE': {
      const on = val === true || val === 'true' || val === 'yes' || val === '1';
      return (
        <Labeled field={field} req={req} locked={locked} highlight={highlight}>
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              role="switch"
              checked={on}
              disabled={locked}
              aria-label={field.label}
              onChange={(e) => setValue(field.id, e.target.checked)}
            />
            {on ? 'Yes' : 'No'}
          </label>
        </Labeled>
      );
    }

    // ── Media ────────────────────────────────────────────────────────────────
    // CAMERA is a TRUE in-app live capture (webcam / rear camera) — NO gallery or
    // file-picker fallback. DOCUMENT / IMAGE legitimately allow files and stay on the
    // MediaField (file-input) path. UPI_QR_SCAN is a live QR decode → stored VPA STRING
    // (a value field, NOT media) — its own scanner component, never a file picker.
    case 'CAMERA':
      return <CameraField {...props} req={req} />;
    case 'IMAGE':
      return <MediaField {...props} req={req} accept="image/*" icon="camera" />;
    case 'UPI_QR_SCAN':
      return <UpiQrScanField {...props} req={req} />;
    case 'DOCUMENT':
      return <MediaField {...props} req={req} accept="image/*,application/pdf" icon="doc" />;
    case 'SIGNATURE':
      return <SignatureField {...props} req={req} />;

    // ── GPS ──────────────────────────────────────────────────────────────────
    case 'GPS_POINT':
      return <GpsField {...props} req={req} />;

    // ── Phone OTP ────────────────────────────────────────────────────────────
    case 'PHONE_OTP':
      return <PhoneOtpField {...props} req={req} />;

    // ── TEXT (default) ───────────────────────────────────────────────────────
    default:
      return (
        <Labeled field={field} req={req} locked={locked} highlight={highlight}>
          <input
            id={field.id}
            type="text"
            className={inputCls}
            value={String(val ?? '')}
            disabled={locked}
            placeholder={field.placeholder}
            onChange={(e) => setValue(field.id, e.target.value)}
          />
        </Labeled>
      );
  }
}

// ── Shared label wrapper ──────────────────────────────────────────────────────

function Labeled({
  field, req, children, locked, highlight,
}: {
  field: FormField;
  req: boolean;
  children: React.ReactNode;
  /**
   * Whether this field is genuinely prefill-locked (field.locked AND a resolved source
   * value). Gating the pill on this — rather than raw `field.locked` — avoids a
   * misleading "Locked" badge on a field whose source cell is blank (still editable).
   */
  locked?: boolean;
  /** The last failed submit pointed at this field — draw an attention ring. */
  highlight?: boolean;
}) {
  return (
    <div className={highlight ? 'ring-2 ring-red-400 rounded-xl p-2 -m-2' : undefined}>
      <div className="flex items-center justify-between mb-1">
        <label htmlFor={field.id} className={labelCls}>
          {field.label}
          <RequiredStar show={req} />
        </label>
        {locked && (
          <span
            data-testid={`lock-icon-${field.id}`}
            className="flex items-center gap-1 text-[10px] text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded-full"
          >
            <Lock className="h-2.5 w-2.5" /> Locked
          </span>
        )}
      </div>
      {children}
      {field.helpText && <p className={helpCls}>{field.helpText}</p>}
    </div>
  );
}

// ── Media field (IMAGE / DOCUMENT) ────────────────────────────────────────────

function MediaField({
  field, values, uploading, uploadError, uploadFile, req, accept, capture, icon, errorFieldIds,
}: FieldRendererProps & {
  req: boolean;
  accept: string;
  capture?: 'environment' | 'user';
  icon: 'camera' | 'doc';
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  // ENR-M2: keep the last picked file so a failed upload can be retried without re-picking.
  const lastFileRef = useRef<File | null>(null);
  const key = typeof values[field.id] === 'string' ? (values[field.id] as string) : '';
  const highlight = Boolean(errorFieldIds?.has(field.id));

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      lastFileRef.current = file;
      await uploadFile(field.id, file);
    }
    // Allow re-selecting the same file.
    if (inputRef.current) inputRef.current.value = '';
  };

  // ENR-M2: re-upload the last picked file after a failure (no re-pick needed).
  const retryUpload = () => {
    if (lastFileRef.current) void uploadFile(field.id, lastFileRef.current);
  };

  const Icon = icon === 'camera' ? Camera : FileText;

  return (
    <Labeled field={field} req={req} highlight={highlight}>
      {key ? (
        <div className="flex items-center gap-2 px-3 py-2.5 bg-green-50 border border-green-200 rounded-xl">
          <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
          <span className="text-xs text-green-700 font-medium truncate">Captured</span>
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="ml-auto text-xs text-green-600 underline px-2 py-1 -my-1"
          >
            Replace
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          className="w-full flex items-center justify-center gap-2 py-2.5 border-2 border-dashed border-gray-200 rounded-xl text-sm text-gray-500 hover:border-[var(--brand-primary)] hover:text-[var(--brand-primary)] disabled:opacity-50 transition-colors"
        >
          {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : icon === 'camera' ? <Icon className="h-4 w-4" /> : <Upload className="h-4 w-4" />}
          {uploading ? 'Uploading…' : icon === 'camera' ? 'Capture photo' : 'Upload file'}
        </button>
      )}
      {/* ENR-M2: per-field upload error + same-file retry (shown only when nothing stored yet). */}
      {uploadError && !key && (
        <div className="mt-2 space-y-1.5">
          <p className="text-xs text-red-600 flex items-start gap-1.5 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
            <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
            Upload failed: {uploadError}
          </p>
          {lastFileRef.current && (
            <button
              type="button"
              onClick={retryUpload}
              disabled={uploading}
              className="w-full flex items-center justify-center gap-2 py-2 rounded-xl text-sm font-semibold bg-[var(--brand-primary)] text-white disabled:opacity-50"
            >
              {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} Retry upload
            </button>
          )}
        </div>
      )}
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        // `capture` on a file input opens the rear camera directly on field phones (D14).
        {...(capture ? { capture } : {})}
        className="hidden"
        aria-label={field.label}
        onChange={onFile}
      />
    </Labeled>
  );
}

// ── Camera field (CAMERA only — TRUE in-app live capture, NO file fallback) ────
//
// Unlike MediaField (a hidden <input type="file">), CAMERA opens the device camera
// in-app via getUserMedia, shows the live stream, and captures the current frame to
// a JPEG that is POSTed through the same `uploadFile` helper (→ stored object key in
// values[field.id]). There is deliberately NO gallery / file-picker fallback — a
// "Capture photo" field must prove a live photo, so on any camera failure we surface
// an inline error + Retry, never a file input.
//
// NOTE: getUserMedia requires a SECURE CONTEXT (HTTPS or localhost). Staging and prod
// are both served over HTTPS, so this is satisfied there and in local dev on localhost.
function CameraField({
  field, values, setValue, uploading, uploadError, uploadFile, captureGps, req, errorFieldIds,
}: FieldRendererProps & { req: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // ENR-M5: re-entrancy guard for openCamera. A ref (not just state) so a synchronous
  // second tap in the same tick — before React re-renders — is still ignored.
  const openingRef = useRef(false);
  // ENR-M2: the last captured frame, kept so a failed upload can be retried without
  // forcing the rep to re-shoot the photo.
  const lastBlobRef = useRef<Blob | null>(null);

  const [live, setLive] = useState(false);
  const [opening, setOpening] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Why the camera could not open (shared classification) → the shared camera error panel.
  const [camErr, setCamErr] = useState<CameraErrorKind | null>(null);

  // Read back through readMediaValue so BOTH a legacy bare-key string and a per-photo
  // `{ key, geo }` value resolve to the same shape (full backward-compat).
  const media = readMediaValue(values[field.id]);
  const key = media.key;
  const geo = media.geo;
  const highlight = Boolean(errorFieldIds?.has(field.id));

  // Stop every track so the camera indicator light turns off promptly.
  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  // Always release the camera on unmount — never leave the light on.
  useEffect(() => () => stopStream(), [stopStream]);

  // Attach the live stream once the <video> is actually mounted (it only renders in
  // the `live` state).
  useEffect(() => {
    if (live && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
    }
  }, [live]);

  const openCamera = useCallback(async () => {
    // ENR-M5: ignore repeat taps while an open is already in flight (or the stream is
    // already live) so we never start a second getUserMedia over the first → orphaned
    // streams / a stuck camera light.
    if (openingRef.current || live) return;
    markCameraUserAction(`scheme-camera-${field.id}`); // only reached from a tap (Capture photo / Retake / Retry)
    setError(null);
    setCamErr(null);
    if (!hasCameraApi()) {
      setCamErr('notfound');
      return;
    }
    openingRef.current = true;
    setOpening(true);
    // Defensively stop any previously-acquired stream before acquiring a new one.
    stopStream();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setLive(true);
    } catch (e) {
      // Shared classification: denied → step-by-step guide; busy / no camera → short messages.
      setCamErr(classifyCameraError(e));
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  }, [live, stopStream, field.id]);

  const cancel = useCallback(() => {
    stopStream();
    setLive(false);
  }, [stopStream]);

  // Upload (+ optional geotag) a captured frame. Extracted so a failed upload can be
  // retried against the SAME blob (ENR-M2) instead of forcing a re-shoot.
  const processBlob = useCallback(
    async (blob: Blob) => {
      lastBlobRef.current = blob;
      setCapturing(true);
      setError(null);
      try {
        if (field.geotag) {
          // Per-photo geotag: fetch a GPS fix AT SHUTTER TIME, concurrently with the
          // upload. `store: false` — this caller owns the stored shape (`{ key, geo }`).
          const [uploadedKey, fix] = await Promise.all([
            uploadFile(field.id, blob, 'capture.jpg', { store: false }),
            captureGps(),
          ]);
          if (!uploadedKey) return; // upload failed — surfaced per-field (uploadError) + globally
          // D2 accuracy cap: a PRESENT-but-too-imprecise fix rejects the shot. A missing
          // fix (denied / timed out) does NOT block — store `{ key }` and let the backend
          // flag it (geo-fence unverifiable).
          if (
            fix &&
            typeof field.gpsMaxAccuracy === 'number' &&
            typeof fix.accuracy === 'number' &&
            fix.accuracy > field.gpsMaxAccuracy
          ) {
            // No ±accuracy figure for the rep (owner 2026-11-28 — it reads as the distance from the outlet).
            setError('Location not precise enough — move to open sky and re-capture.');
            return; // photo NOT stored → field stays uncaptured, Retry re-opens the camera
          }
          setValue(field.id, fix ? { key: uploadedKey, geo: fix } : { key: uploadedKey });
        } else {
          // Non-geotag CAMERA: uploadFile stores the bare key string.
          await uploadFile(field.id, blob, 'capture.jpg');
        }
      } finally {
        setCapturing(false);
      }
    },
    [field.id, field.geotag, field.gpsMaxAccuracy, uploadFile, captureGps, setValue],
  );

  const capture = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    // Size the canvas to the video's intrinsic frame so the stored image is full-res.
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    // Frame is captured synchronously above — release the camera immediately and enter the
    // busy state SYNCHRONOUSLY (ENR-M1). `processBlob` also sets `capturing` (for the
    // retry-upload path), but setting it here first closes the shutter→encode gap where
    // `live` is already false and the fallback "Capture photo" button would otherwise
    // re-enable and re-open the camera mid-encode.
    stopStream();
    setLive(false);
    setCapturing(true);
    canvas.toBlob(
      (blob) => {
        // Encode failed → nothing to upload; clear the busy state we just set.
        if (!blob) { setCapturing(false); return; }
        void processBlob(blob);
      },
      'image/jpeg',
      0.9,
    );
  }, [stopStream, processBlob]);

  // ENR-M2: re-upload the last captured frame after a failed upload — no re-shoot needed.
  const retryUpload = useCallback(() => {
    if (lastBlobRef.current) void processBlob(lastBlobRef.current);
  }, [processBlob]);

  const busy = uploading || capturing || opening;

  return (
    <Labeled field={field} req={req} highlight={highlight}>
      {/* `live` is checked BEFORE `key`: a Retake of a captured photo must show the live camera (it used to keep
          showing "Captured" with the new stream running unseen — no video, camera light on). */}
      {live ? (
        <div className="space-y-2">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            aria-label={field.label}
            className="w-full rounded-xl bg-black aspect-[3/4] object-cover"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={capture}
              disabled={busy}
              className="flex-1 py-2 rounded-xl text-sm font-semibold bg-[var(--brand-primary)] text-white disabled:opacity-50 flex items-center justify-center gap-1.5"
            >
              <Camera className="h-4 w-4" /> Capture
            </button>
            <button
              type="button"
              onClick={cancel}
              className="px-4 py-2 rounded-xl text-sm bg-gray-100 text-gray-600 flex items-center gap-1.5"
            >
              <X className="h-3.5 w-3.5" /> Cancel
            </button>
          </div>
        </div>
      ) : key ? (
        // Confirmed state — mirrors the other media fields. Retake re-opens the CAMERA
        // (never a file dialog).
        <div className="space-y-1">
          <div className="flex items-center gap-2 px-3 py-2.5 bg-green-50 border border-green-200 rounded-xl">
            <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
            <span className="text-xs text-green-700 font-medium truncate">Captured</span>
            <button
              type="button"
              onClick={openCamera}
              className="ml-auto text-xs text-green-600 underline px-2 py-1 -my-1"
            >
              Retake
            </button>
          </div>
          {geo ? (
            // Neutral tone — a captured fix is NOT the same as "inside the fence" (the client
            // can't know the fence verdict); avoid a green ✓ that reads as approval.
            <p className="flex items-center gap-1 text-[10px] text-gray-500 font-medium">
              <MapPin className="h-3 w-3 shrink-0" />
              location captured
            </p>
          ) : field.geotag ? (
            // Geotag was requested but no fix was obtained (denied / timed out) — tell the rep,
            // since a fence-required photo with no location gets flagged for review.
            <p className="flex items-center gap-1 text-[10px] text-amber-600 font-medium">
              <AlertCircle className="h-3 w-3 shrink-0" />
              saved without location — Retake to add it
            </p>
          ) : null}
          {/* Retake refused → the same camera error panel; Cancel keeps the captured photo. */}
          {camErr && (
            <CameraErrorPanel
              kind={camErr}
              onRetry={() => void openCamera()}
              disabled={busy}
              actionLabel="Retake"
              testIdPrefix={`scheme-camera-${field.id}`}
              secondaryAction={{ label: 'Cancel — keep the captured photo', onClick: () => setCamErr(null) }}
            />
          )}
        </div>
      ) : camErr ? (
        <CameraErrorPanel
          kind={camErr}
          onRetry={() => void openCamera()}
          disabled={busy}
          actionLabel="Capture photo"
          testIdPrefix={`scheme-camera-${field.id}`}
        />
      ) : error ? (
        <div className="space-y-2">
          <p className="text-xs text-red-600 flex items-start gap-1.5 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
            <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
            {error}
          </p>
          <button
            type="button"
            onClick={openCamera}
            className="w-full flex items-center justify-center gap-2 py-2.5 border-2 border-dashed border-gray-200 rounded-xl text-sm text-gray-500 hover:border-[var(--brand-primary)] hover:text-[var(--brand-primary)] transition-colors"
          >
            <Camera className="h-4 w-4" /> Retry
          </button>
        </div>
      ) : uploadError ? (
        // ENR-M2: the upload of the just-captured frame failed — show it on THIS field and
        // offer a same-frame retry (re-uploads without re-shooting) or a fresh Retake.
        <div className="space-y-2">
          <p className="text-xs text-red-600 flex items-start gap-1.5 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5">
            <AlertCircle className="h-3.5 w-3.5 text-red-500 shrink-0 mt-0.5" />
            Upload failed: {uploadError}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={retryUpload}
              disabled={busy || !lastBlobRef.current}
              className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-semibold bg-[var(--brand-primary)] text-white disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} Retry upload
            </button>
            <button
              type="button"
              onClick={openCamera}
              disabled={busy}
              className="px-4 py-2.5 rounded-xl text-sm bg-gray-100 text-gray-600 flex items-center gap-1.5 disabled:opacity-50"
            >
              <Camera className="h-3.5 w-3.5" /> Retake
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={openCamera}
          disabled={busy}
          className="w-full flex items-center justify-center gap-2 py-2.5 border-2 border-dashed border-gray-200 rounded-xl text-sm text-gray-500 hover:border-[var(--brand-primary)] hover:text-[var(--brand-primary)] disabled:opacity-50 transition-colors"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
          {opening ? 'Opening camera…' : capturing && !uploading ? 'Tagging location…' : busy ? 'Uploading…' : 'Capture photo'}
        </button>
      )}
      {/* Off-screen canvas — the capture target; never shown to the user. */}
      <canvas ref={canvasRef} className="hidden" />
    </Labeled>
  );
}

// ── UPI QR scan field (UPI_QR_SCAN — TRUE live QR decode → stored VPA string) ──
//
// A live rear-camera QR scanner. Opens getUserMedia({video:{facingMode:'environment'}}),
// polls frames every ~300ms, decodes with jsqr (dynamic import → kept out of the SSR
// bundle), extracts the UPI VPA via parseUpiFromQr, and stores the VPA STRING into
// values[field.id] — NOT an image / object key (never calls uploadFile). There is
// deliberately NO gallery / file-picker and NO manual typing: a scanned VPA must come from
// a live QR. Mirrors CameraField's lifecycle (re-entrancy guard, stop-all-tracks on
// unmount / cancel / success) and error handling (camera denied/unavailable → inline error
// + Retry). getUserMedia needs a SECURE CONTEXT (HTTPS or localhost) — satisfied on
// staging/prod (HTTPS) and local dev (localhost).
function UpiQrScanField({
  field, values, setValue, req, errorFieldIds,
}: FieldRendererProps & { req: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Re-entrancy guard (mirrors CameraField): a synchronous second tap before React
  // re-renders must not start a second getUserMedia over the first.
  const openingRef = useRef(false);

  const [live, setLive] = useState(false);
  const [opening, setOpening] = useState(false);
  // Why the camera could not open (shared classification) → the shared camera error panel.
  const [camErr, setCamErr] = useState<CameraErrorKind | null>(null);

  // The stored value is the extracted VPA string (never an object key).
  const vpa = typeof values[field.id] === 'string' ? (values[field.id] as string) : '';
  const highlight = Boolean(errorFieldIds?.has(field.id));

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  // Always release the camera on unmount — never leave the light on.
  useEffect(() => () => stopStream(), [stopStream]);

  // Attach the live stream once the <video> is actually mounted (renders only while `live`).
  useEffect(() => {
    if (live && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
    }
  }, [live]);

  const cancel = useCallback(() => {
    stopStream();
    setLive(false);
  }, [stopStream]);

  const openCamera = useCallback(async () => {
    if (openingRef.current || live) return;
    markCameraUserAction(`scheme-qr-${field.id}`); // only reached from a tap (Scan / Rescan / Retry)
    setCamErr(null);
    if (!hasCameraApi()) {
      setCamErr('notfound');
      return;
    }
    openingRef.current = true;
    setOpening(true);
    stopStream();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setLive(true);
    } catch (e) {
      // Shared classification: denied → step-by-step guide; busy / no camera → short messages.
      setCamErr(classifyCameraError(e));
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  }, [live, stopStream, field.id]);

  // Poll frames while live: draw video → canvas → jsqr decode → parseUpiFromQr. On a valid
  // VPA, store the STRING and stop the camera. An invalid / non-UPI QR is ignored (keep
  // scanning). jsqr is dynamically imported so it never enters the SSR bundle.
  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    const intervalId = setInterval(() => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      canvas.width = video.videoWidth || 320;
      canvas.height = video.videoHeight || 240;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      void import('jsqr').then(({ default: jsqr }) => {
        if (cancelled) return;
        const result = jsqr(imageData.data, imageData.width, imageData.height);
        if (!result) return;
        const parsed = parseUpiFromQr(result.data);
        if (parsed) {
          setValue(field.id, parsed);
          stopStream();
          setLive(false);
        }
      });
    }, 300);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [live, field.id, setValue, stopStream]);

  return (
    <Labeled field={field} req={req} highlight={highlight}>
      {/* `live` is checked BEFORE `vpa` so Rescan (which keeps the old VPA until a new
          decode succeeds) actually shows the camera; a cancelled rescan falls back to the
          previously-scanned VPA. */}
      {live ? (
        <div className="space-y-2">
          <div
            data-testid="upi-qr-camera-view"
            className="relative rounded-xl overflow-hidden border border-gray-200 bg-black aspect-square"
          >
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
              <div className="w-48 h-48 border-2 border-white/70 rounded-2xl" />
            </div>
            <p className="absolute bottom-3 left-0 right-0 text-center text-xs text-white/80 z-10">
              Point camera at the UPI QR code
            </p>
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              aria-label={field.label}
              className="w-full h-full object-cover"
            />
          </div>
          <button
            type="button"
            onClick={cancel}
            className="px-4 py-2 rounded-xl text-sm bg-gray-100 text-gray-600 flex items-center gap-1.5"
          >
            <X className="h-3.5 w-3.5" /> Cancel
          </button>
        </div>
      ) : camErr ? (
        <CameraErrorPanel
          kind={camErr}
          onRetry={() => void openCamera()}
          disabled={opening}
          actionLabel={vpa ? 'Rescan' : 'Scan UPI QR'}
          testIdPrefix={`scheme-qr-${field.id}`}
          // A refused Rescan must not strand the rep: Cancel returns to the UPI ID already scanned.
          secondaryAction={vpa ? { label: 'Cancel — keep the scanned UPI ID', onClick: () => setCamErr(null) } : undefined}
        />
      ) : vpa ? (
        // Confirmed — the extracted VPA shown read-only; Rescan re-opens the camera and
        // keeps this value until a NEW decode succeeds (or is cleared on a fresh scan).
        <div
          id={field.id}
          data-testid={`upi-scanned-${field.id}`}
          className="flex items-center gap-2 px-3 py-2.5 bg-green-50 border border-green-200 rounded-xl"
        >
          <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-[10px] font-semibold text-green-700">UPI ID scanned</p>
            <p className="text-xs font-mono text-green-800 truncate">{vpa}</p>
          </div>
          <button
            type="button"
            onClick={openCamera}
            className="ml-auto text-xs text-green-600 underline px-2 py-1 -my-1 shrink-0"
          >
            Rescan
          </button>
        </div>
      ) : (
        // NOTE: no id={field.id} on this button — a <label htmlFor> would otherwise
        // override its accessible name (mirrors CameraField). The error ring still lands
        // via errorFieldIds; the confirmed row above carries id={field.id} as the anchor.
        <button
          type="button"
          onClick={openCamera}
          disabled={opening}
          className="w-full flex items-center justify-center gap-2 py-2.5 border-2 border-dashed border-gray-200 rounded-xl text-sm text-gray-500 hover:border-[var(--brand-primary)] hover:text-[var(--brand-primary)] disabled:opacity-50 transition-colors"
        >
          {opening ? <Loader2 className="h-4 w-4 animate-spin" /> : <QrCode className="h-4 w-4" />}
          {opening ? 'Opening camera…' : 'Scan UPI QR'}
        </button>
      )}
      {/* Off-screen canvas — the decode target; never shown to the user. */}
      <canvas ref={canvasRef} className="hidden" />
    </Labeled>
  );
}

// ── Signature field (canvas draw → upload PNG → media key) ─────────────────────

function SignatureField({ field, values, uploading, uploadError, uploadFile, req, errorFieldIds, setSignatureUnsaved }: FieldRendererProps & { req: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const dirty = useRef(false);
  // SIG-2: hint shown when "Save signature" is tapped on an empty canvas — a no-op that
  // must NOT read as a silent success.
  const [emptyHint, setEmptyHint] = useState(false);
  const key = typeof values[field.id] === 'string' ? (values[field.id] as string) : '';
  const highlight = Boolean(errorFieldIds?.has(field.id));

  // H6: the canvas is drawn at a fixed bitmap size (320×120) but stretched by CSS
  // (`w-full`). Map the pointer from CSS pixels into bitmap pixels by scaling on each
  // axis — otherwise the ink lands offset from the cursor at any width ≠ 320px.
  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (canvas.width / rect.width),
      y: (e.clientY - rect.top) * (canvas.height / rect.height),
    };
  };
  const start = (e: React.PointerEvent<HTMLCanvasElement>) => {
    drawing.current = true;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const { x, y } = pos(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
  };
  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const { x, y } = pos(e);
    ctx.lineTo(x, y);
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 2;
    ctx.stroke();
    if (!dirty.current) {
      // First stroke: mark the field as having drawn-but-unsaved ink so Submit blocks
      // until it's saved (SIG-2).
      dirty.current = true;
      setEmptyHint(false);
      setSignatureUnsaved?.(field.id, true);
    }
  };
  const end = () => {
    drawing.current = false;
  };
  const clear = () => {
    const c = canvasRef.current;
    c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
    dirty.current = false;
    setEmptyHint(false);
    // Nothing to lose once cleared → Submit is no longer blocked on this field.
    setSignatureUnsaved?.(field.id, false);
  };
  const save = () => {
    const c = canvasRef.current;
    if (!c || !dirty.current) {
      // Empty canvas → surface a hint instead of a confusing silent no-op (SIG-2b).
      setEmptyHint(true);
      return;
    }
    setEmptyHint(false);
    c.toBlob((blob) => {
      if (!blob) return;
      void (async () => {
        const uploadedKey = await uploadFile(field.id, blob, 'signature.png');
        // Only clear the unsaved flag once the PNG is actually stored — a failed upload
        // must keep Submit blocked so the signature can't be silently lost (SIG-2c).
        if (uploadedKey) setSignatureUnsaved?.(field.id, false);
      })();
    }, 'image/png');
  };

  return (
    <Labeled field={field} req={req} highlight={highlight}>
      {key ? (
        <div className="flex items-center gap-2 px-3 py-2.5 bg-green-50 border border-green-200 rounded-xl">
          <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
          <span className="text-xs text-green-700 font-medium">Signature captured</span>
          <button type="button" onClick={clear} className="ml-auto text-xs text-green-600 underline px-2 py-1 -my-1">
            Re-sign
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          <canvas
            id={field.id}
            ref={canvasRef}
            width={320}
            height={120}
            aria-label={field.label}
            className="w-full border border-gray-200 rounded-xl bg-white touch-none"
            onPointerDown={start}
            onPointerMove={move}
            onPointerUp={end}
            onPointerLeave={end}
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={save}
              disabled={uploading}
              className="flex-1 py-2 rounded-xl text-sm font-semibold bg-[var(--brand-primary)] text-white disabled:opacity-50 flex items-center justify-center gap-1.5"
            >
              {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Save signature
            </button>
            <button type="button" onClick={clear} className="px-4 py-2 rounded-xl text-sm bg-gray-100 text-gray-600">
              Clear
            </button>
          </div>
          {emptyHint && (
            <p className="text-[11px] text-amber-600 flex items-center gap-1">
              <AlertCircle className="h-3 w-3 shrink-0" /> Draw your signature above first.
            </p>
          )}
          {/* ENR-M2: the signature PNG upload failed — surface it here and let "Save signature"
              (still enabled, canvas intact) retry the same drawing. */}
          {uploadError && (
            <p className="text-[11px] text-red-600 flex items-start gap-1 bg-red-50 border border-red-200 rounded-lg px-2 py-1.5">
              <AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
              Upload failed: {uploadError} — tap “Save signature” to retry.
            </p>
          )}
        </div>
      )}
    </Labeled>
  );
}

// ── GPS field ─────────────────────────────────────────────────────────────────

function GpsField({ field, values, setValue, captureGps, req, errorFieldIds }: FieldRendererProps & { req: boolean }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const v = values[field.id] as GpsCapture | undefined;
  const auto = (field.captureTrigger ?? 'MANUAL') === 'ON_SUBMIT';
  const highlight = Boolean(errorFieldIds?.has(field.id));

  const capture = async () => {
    setLoading(true);
    setError('');
    const fix = await captureGps();
    setLoading(false);
    if (fix) setValue(field.id, fix);
    else setError('Could not get location. Please try again.');
  };

  return (
    <Labeled field={field} req={req} highlight={highlight}>
      {v && typeof v.lat === 'number' ? (
        <div className="flex items-center gap-2 px-3 py-2.5 bg-green-50 border border-green-200 rounded-xl">
          <CheckCircle className="h-3.5 w-3.5 text-green-500 shrink-0" />
          <span className="text-xs text-green-700 font-medium">
            {v.lat.toFixed(6)}, {v.lng.toFixed(6)}
          </span>
          <button type="button" onClick={capture} className="text-xs text-green-600 underline ml-auto px-2 py-1 -my-1">
            Re-capture
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={capture}
          disabled={loading}
          className="w-full flex items-center justify-center gap-2 py-2.5 border border-dashed border-green-300 bg-green-50 rounded-xl text-sm font-medium text-green-700 hover:bg-green-100 disabled:opacity-50 transition-colors"
        >
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
          {loading ? 'Getting location…' : auto ? 'Capture (auto on submit)' : 'Capture location'}
        </button>
      )}
      {error && <p className="text-xs text-red-500 mt-1">{error}</p>}
    </Labeled>
  );
}

// ── Phone-OTP field (D16) ─────────────────────────────────────────────────────

// ENR-M4: resend throttle + code lifetime. 30s between resends (stop spamming the send
// endpoint); 5-min code TTL after which the field flips to an expired state that only
// Resend clears. Kept FE-only — the backend still authoritatively validates the code.
const OTP_RESEND_COOLDOWN_S = 30;
const OTP_TTL_S = 300;

function PhoneOtpField({
  field, values, setValue, context, subject, otpVerified, setOtpVerified, ownerPhoneMasked, req, prefill, errorFieldIds, previewMode,
}: FieldRendererProps & { req: boolean }) {
  const { schemeId, outletApproved } = context;
  const highlight = Boolean(errorFieldIds?.has(field.id));
  const [otp, setOtp] = useState('');
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [sent, setSent] = useState(false);
  const [locked, setLocked] = useState(outletApproved);
  const [phoneMasked, setPhoneMasked] = useState(ownerPhoneMasked ?? '');
  const [error, setError] = useState('');
  // ENR-M4: send timestamp drives both the resend cooldown countdown and the code-expiry
  // state. A single 1s interval (below) derives `cooldown`/`expired` from it and is torn
  // down on unmount / once verified.
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (sentAt == null || otpVerified) return;
    const tick = () => {
      const elapsed = Math.floor((Date.now() - sentAt) / 1000);
      setCooldown(Math.max(0, OTP_RESEND_COOLDOWN_S - elapsed));
      if (elapsed >= OTP_TTL_S) setExpired(true);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t); // cleans up on unmount and whenever sentAt/otpVerified changes
  }, [sentAt, otpVerified]);
  // A per-field LOCKED phone is enforced ONLY when a roster number actually exists for
  // this row (matches the backend: no roster value → falls back to an editable typed
  // number, never a disabled empty input that would dead-end the OTP send).
  const prefillVal = resolvePrefillValue(field, prefill);
  const hasPrefill = prefillVal !== undefined && prefillVal !== null && prefillVal !== '';
  // Pinned outlets never edit the number; a locked-with-roster-value field is read-only;
  // everyone else (incl. locked-but-no-roster-value) types it.
  const editable = !outletApproved && (!field.locked || !hasPrefill);
  const typed = String(values[field.id] ?? '');
  // A per-field LOCKED phone (D13a) on a non-approved row WITH a roster number: show it
  // read-only. The backend authoritatively OTPs that number on send, so the filler must
  // not be able to type a different one.
  const fieldLocked = !outletApproved && Boolean(field.locked) && hasPrefill;
  // ENR-M4: the number to echo in the "Code sent to …" confirmation — the server's masked
  // number when pinned/returned, else the typed number. L1: mask the typed number too
  // (last 4 only, matching the "••••1234" pinned-owner format) so a rep-typed number is
  // never echoed back in full.
  const confirmTo = phoneMasked || (editable && typed ? `••••${typed.slice(-4)}` : '');

  const send = async () => {
    setSending(true);
    setError('');
    const res = await schemeApi.sendOtp(schemeId, {
      ...subject,
      mobile: editable ? typed : undefined,
    });
    setSending(false);
    if (res.success) {
      setSent(true);
      setLocked(res.data.locked);
      setPhoneMasked(res.data.phoneMasked);
      // ENR-M4: (re)start the cooldown + code-lifetime clock and clear any stale entered code.
      setSentAt(Date.now());
      setCooldown(OTP_RESEND_COOLDOWN_S);
      setExpired(false);
      setOtp('');
    } else {
      setError(res.error);
    }
  };

  // ENR-H3: reset the whole OTP flow so a NEW number forces a fresh Send OTP. Clears the
  // sent/verified state + the entered code and re-enables the phone input.
  const changeNumber = () => {
    setSent(false);
    setOtp('');
    setError('');
    setOtpVerified(false);
    // ENR-M4: drop the cooldown/expiry clock too — a new number starts fresh.
    setSentAt(null);
    setCooldown(0);
    setExpired(false);
  };

  const verify = async () => {
    setVerifying(true);
    setError('');
    const res = await schemeApi.verifyOtp(schemeId, {
      ...subject,
      mobile: editable ? typed : undefined,
      otp,
    });
    setVerifying(false);
    if (res.success && res.data.verified) {
      setOtpVerified(true);
      // Record the verified number as the field value (backend re-pins on submit).
      setValue(field.id, res.data.phone);
    } else {
      setError(res.success ? 'Invalid OTP' : res.error);
    }
  };

  return (
    <Labeled field={field} req={req} locked={Boolean(field.locked) && hasPrefill} highlight={highlight}>
      {outletApproved || locked ? (
        // ENR-M3: carry the field id here too so a failed-submit scroll/focus lands on the
        // pinned-owner OTP block (this branch renders no input to hold the id otherwise).
        <div id={field.id}>
          <div className="flex items-center gap-2 px-3 py-2.5 bg-blue-50 border border-blue-200 rounded-xl">
            <Lock className="h-3.5 w-3.5 text-blue-500 shrink-0" />
            <span className="text-xs text-blue-700 font-medium">
              OTP to owner on file{phoneMasked ? ` (${phoneMasked})` : ''}
            </span>
          </div>
          {/* ENR-L6: make it explicit the code goes to the OUTLET OWNER's phone (not the
              rep's) so the rep has the owner ready to read it out. */}
          <p className="text-[11px] text-gray-500 mt-1">
            This code is sent to the outlet owner&apos;s phone (not yours) — have the owner ready to share it.
          </p>
        </div>
      ) : fieldLocked ? (
        // Locked, roster-prefilled number — read-only. Backend OTPs this number on send.
        <input
          id={field.id}
          type="tel"
          inputMode="numeric"
          className={inputCls}
          value={typed}
          disabled
          placeholder={field.placeholder ?? '10-digit mobile'}
          aria-label={field.label}
        />
      ) : (
        <input
          id={field.id}
          type="tel"
          inputMode="numeric"
          className={inputCls}
          value={typed}
          // ENR-H3: once the OTP is sent, LOCK the number until the rep explicitly taps
          // "Change number" — otherwise they could verify number A's code against an
          // edited number B, so the recorded consent phone would diverge from the code.
          disabled={otpVerified || sent}
          placeholder={field.placeholder ?? '10-digit mobile'}
          aria-label={field.label}
          onChange={(e) => setValue(field.id, e.target.value)}
        />
      )}

      {previewMode ? (
        // Preview/dry-run: no real OTP endpoints — the step is auto-satisfied so it doesn't
        // block the preview. The number stays editable so a required 10-digit value still
        // validates like the real form.
        <div className="flex items-center gap-1.5 mt-2 text-xs text-green-700 font-medium">
          <ShieldCheck className="h-3.5 w-3.5 text-green-500" /> Verified{' '}
          <span className="text-gray-400 font-normal">(preview — OTP auto-passed)</span>
        </div>
      ) : otpVerified ? (
        <div className="flex items-center gap-1.5 mt-2 text-xs text-green-700 font-medium">
          <ShieldCheck className="h-3.5 w-3.5 text-green-500" /> Verified
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          {!sent ? (
            <button
              type="button"
              onClick={send}
              disabled={sending || (editable && typed.replace(/\D/g, '').length < 10)}
              className="text-sm font-semibold text-[var(--brand-primary)] hover:underline disabled:opacity-40 disabled:no-underline flex items-center gap-1.5"
            >
              {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Send OTP
            </button>
          ) : (
            <div className="space-y-1.5">
              {/* ENR-M4: confirm the code was sent (and to which number), or that it expired. */}
              {expired ? (
                <p className="text-[11px] text-amber-600 flex items-center gap-1">
                  <AlertCircle className="h-3 w-3 shrink-0" /> Code expired — tap Resend for a new one.
                </p>
              ) : (
                <p className="text-[11px] text-gray-500">
                  Code sent{confirmTo ? ` to ${confirmTo}` : ''}.
                </p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="tel"
                  inputMode="numeric"
                  className={inputCls + ' flex-1'}
                  value={otp}
                  placeholder="Enter OTP"
                  aria-label="Enter OTP"
                  onChange={(e) => setOtp(e.target.value)}
                />
                <button
                  type="button"
                  onClick={verify}
                  // ENR-M4: an expired code can't be verified — force a Resend first.
                  disabled={verifying || otp.length < 4 || expired}
                  className="px-3 py-2.5 rounded-xl text-sm font-semibold bg-[var(--brand-primary)] text-white disabled:opacity-40 flex items-center gap-1.5"
                >
                  {verifying ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Verify
                </button>
                <button
                  type="button"
                  onClick={send}
                  // ENR-M4: throttle resends behind a 30s countdown so the send endpoint
                  // can't be spammed. Expiry does NOT block resend (only the cooldown does).
                  disabled={sending || cooldown > 0}
                  className="text-xs text-gray-500 underline px-2 py-2 disabled:opacity-40 disabled:no-underline whitespace-nowrap"
                >
                  {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend'}
                </button>
              </div>
              {editable && (
                <button type="button" onClick={changeNumber} className="text-xs text-gray-500 underline py-1">
                  Change number
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {error && (
        <p className="text-xs text-red-500 mt-1 flex items-center gap-1">
          <X className="h-3 w-3" /> {error}
        </p>
      )}
    </Labeled>
  );
}

export default SchemeFormRenderer;
