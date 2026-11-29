'use client';

/**
 * Government Registration Document picker — the sales KYC capture form's dropdown + per-type fields
 * (KYC-GOV-REGISTRATION-DESIGN.md §8.1). Rendered ONLY when the tenant flag `kycGovRegistrationDoc` is ON; a flag-OFF
 * tenant (Deoleo) never mounts it, so its form stays byte-identical.
 *
 * - GST Certificate (default): only the dropdown — the page keeps today's GST Number + PAN fields untouched.
 * - FSSAI / Trade / Shop & Establishment / Udyam: a "Registration No." field (compulsory in STANDARD).
 * - Others: "Document name" (compulsory in STANDARD, 2–80) + an optional "Registration No.".
 * - SO-Declaration variant (`required=false`): nothing is compulsory, but whatever is typed must be valid.
 *
 * The pure helpers below are the single source for the page's checklist, its submit guard AND the inline errors, so
 * the checklist can never disagree with the gate. The server (KycService.create) is authoritative for every rule.
 */

import React, { useId, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import {
  GOV_REG_HEADING,
  GOV_REG_LABELS,
  GOV_REG_NUMBER_REQUIRED,
  GOV_REG_FREE_TEXT_MAX,
  GOV_REG_NAME_MAX,
  govRegNameError,
  govRegNumberError,
  normalizeGovRegNumber,
  type GovRegistrationDocType,
} from '@/lib/gov-registration';

/* ─── Pure helpers (shared by the page's checklist, submit guard and the inline errors) ─────────────────────── */

/** Is the registration number compulsory for this type in this variant? (Others: never; SO variant: never.) */
export function govRegNumberRequired(type: GovRegistrationDocType, required: boolean): boolean {
  return required && GOV_REG_NUMBER_REQUIRED.has(type);
}

/** Server-worded error for the registration number (null = OK / not applicable). */
export function govRegNumberIssue(type: GovRegistrationDocType, number: string, required: boolean): string | null {
  if (type === 'GST_CERTIFICATE') return null;
  return govRegNumberError(type, normalizeGovRegNumber(number), govRegNumberRequired(type, required));
}

/** Server-worded error for the Others document name (null = OK / not applicable). */
export function govRegNameIssue(type: GovRegistrationDocType, name: string, required: boolean): string | null {
  if (type !== 'GOVREG_OTHER') return null;
  return govRegNameError(name, required);
}

/**
 * Checklist items for the registration fields (number / name). Empty when the fields are not editable this submission
 * (a locked re-KYC never demands them) or the type is GST (the page's existing GST checks apply).
 */
export function govRegistrationChecklist(args: {
  type: GovRegistrationDocType;
  number: string;
  name: string;
  required: boolean;
  editable: boolean;
}): string[] {
  const { type, number, name, required, editable } = args;
  if (!editable || type === 'GST_CERTIFICATE') return [];
  const out: string[] = [];
  const optionalSuffix = required ? '' : ' (or leave it blank)';
  if (govRegNameIssue(type, name, required)) {
    out.push(name.trim() === '' ? 'Document name' : `A valid document name (2–80 characters)${optionalSuffix}`);
  }
  if (govRegNumberIssue(type, number, required)) {
    out.push(number.trim() === '' ? 'Registration No.' : `A valid Registration No.${optionalSuffix}`);
  }
  return out;
}

/** The first server-worded error for the registration fields (submit guard), or null. */
export function govRegistrationFirstError(args: {
  type: GovRegistrationDocType;
  number: string;
  name: string;
  required: boolean;
  editable: boolean;
}): string | null {
  const { type, number, name, required, editable } = args;
  if (!editable) return null;
  return govRegNameIssue(type, name, required) ?? govRegNumberIssue(type, number, required);
}

/** The `govRegistration` request object (§4.4): `{ type, number?, name? }` — absent keys omitted, values normalized. */
export function govRegistrationPayload(
  type: GovRegistrationDocType,
  number: string,
  name: string,
): { type: GovRegistrationDocType; number?: string; name?: string } {
  if (type === 'GST_CERTIFICATE') return { type };
  const n = normalizeGovRegNumber(number);
  const nm = type === 'GOVREG_OTHER' ? name.trim() : '';
  return { type, ...(n ? { number: n } : {}), ...(nm ? { name: nm } : {}) };
}

/* ─── Per-type input hints (shown in the same slot the inline error replaces → no layout jump) ───────────────── */

const NUMBER_HINT: Partial<Record<GovRegistrationDocType, string>> = {
  GOVREG_FSSAI_LICENSE: '14 digits, as printed on the FSSAI License',
  GOVREG_UDYAM_CERTIFICATE: 'Format: UDYAM-XX-00-0000000',
  GOVREG_TRADE_LICENSE: `As printed on the Trade License (up to ${GOV_REG_FREE_TEXT_MAX} characters)`,
  GOVREG_SHOP_ESTABLISHMENT: `As printed on the certificate (up to ${GOV_REG_FREE_TEXT_MAX} characters)`,
  GOVREG_OTHER: `If the document has one (up to ${GOV_REG_FREE_TEXT_MAX} characters)`,
};

const NUMBER_PLACEHOLDER: Partial<Record<GovRegistrationDocType, string>> = {
  GOVREG_FSSAI_LICENSE: '12345678901234',
  GOVREG_UDYAM_CERTIFICATE: 'UDYAM-MH-01-0001234',
  GOVREG_TRADE_LICENSE: 'Trade License number',
  GOVREG_SHOP_ESTABLISHMENT: 'Registration number',
  GOVREG_OTHER: 'Registration number',
};

/** Max characters the number input accepts (FSSAI 14, Udyam 19, free text 50). */
const NUMBER_MAX_LEN: Partial<Record<GovRegistrationDocType, number>> = {
  GOVREG_FSSAI_LICENSE: 14,
  GOVREG_UDYAM_CERTIFICATE: 19,
  GOVREG_TRADE_LICENSE: GOV_REG_FREE_TEXT_MAX,
  GOVREG_SHOP_ESTABLISHMENT: GOV_REG_FREE_TEXT_MAX,
  GOVREG_OTHER: GOV_REG_FREE_TEXT_MAX,
};

/* ─── Component ───────────────────────────────────────────────────────────────────────────────────────────── */

export interface GovRegistrationPickerProps {
  type: GovRegistrationDocType;
  /** Selectable types (GOV_REG_DOC_TYPES order; narrowed to the same GST-ness when the GST number is locked). */
  options: readonly GovRegistrationDocType[];
  onTypeChange: (t: GovRegistrationDocType) => void;
  number: string;
  onNumberChange: (v: string) => void;
  name: string;
  onNameChange: (v: string) => void;
  /** STANDARD = true (asterisks + compulsory fields); SO-Declaration variant = false (optional-but-valid). */
  required: boolean;
  /** Locked on a field-level re-KYC that did not reopen the registration document (or after submit). */
  locked: boolean;
  /** Re-KYC badge rendered next to the dropdown label (the page's FlagBadge). */
  badge?: React.ReactNode;
  inputClassName: string;
  labelClassName: string;
  /** Extra classes for locked / flagged inputs (the page's flagCls). */
  stateClassName?: string;
}

export function GovRegistrationPicker(props: GovRegistrationPickerProps) {
  const {
    type, options, onTypeChange, number, onNumberChange, name, onNameChange,
    required, locked, badge, inputClassName, labelClassName, stateClassName = '',
  } = props;
  const uid = useId();
  const selectId = `${uid}-type`;
  const numberId = `${uid}-number`;
  const nameId = `${uid}-name`;
  const numberHintId = `${uid}-number-hint`;
  const nameHintId = `${uid}-name-hint`;
  // Inline errors show once the rep has left the field (blank-required items are listed in the step checklist too).
  const [touched, setTouched] = useState<{ number: boolean; name: boolean }>({ number: false, name: false });

  const isGst = type === 'GST_CERTIFICATE';
  const isOther = type === 'GOVREG_OTHER';
  const numberRequired = govRegNumberRequired(type, required);
  const numberErr = touched.number ? govRegNumberIssue(type, number, required) : null;
  const nameErr = touched.name ? govRegNameIssue(type, name, required) : null;
  const errCls = 'border-red-300 bg-red-50/40 focus:border-red-400 focus:ring-red-200/40';
  const star = <span className="text-red-500" aria-hidden="true"> *</span>;
  const optional = <span className="text-[10px] text-gray-400 font-normal"> (optional)</span>;

  const handleTypeChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value as GovRegistrationDocType;
    if (next === type) return;
    setTouched({ number: false, name: false });
    onTypeChange(next);
  };

  // Registration numbers are stored upper-cased (normalizeGovRegNumber); FSSAI accepts digits only.
  const handleNumberChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    onNumberChange(type === 'GOVREG_FSSAI_LICENSE' ? raw.replace(/\D/g, '') : raw.toUpperCase());
  };

  return (
    <div className="space-y-3" data-testid="gov-registration-picker">
      <div>
        <label htmlFor={selectId} className={labelClassName}>
          {GOV_REG_HEADING}
          {required && star}
          {badge}
        </label>
        <select
          id={selectId}
          data-testid="gov-registration-type"
          className={`${inputClassName} ${stateClassName}`}
          value={type}
          onChange={handleTypeChange}
          disabled={locked}
          aria-required={required}
        >
          {options.map((t) => (
            <option key={t} value={t}>{GOV_REG_LABELS[t]}</option>
          ))}
        </select>
      </div>

      {isOther && (
        <div>
          <label htmlFor={nameId} className={labelClassName}>
            Document name{required ? star : optional}
          </label>
          <input
            id={nameId}
            data-testid="gov-registration-name"
            className={`${inputClassName} ${stateClassName} ${nameErr ? errCls : ''}`}
            placeholder="e.g. Drug License"
            maxLength={GOV_REG_NAME_MAX}
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            onBlur={() => setTouched((t) => ({ ...t, name: true }))}
            disabled={locked}
            readOnly={locked}
            aria-required={required}
            aria-invalid={!!nameErr}
            aria-describedby={nameHintId}
          />
          <p id={nameHintId} role={nameErr ? 'alert' : undefined}
            className={`text-[11px] mt-1 flex items-center gap-1 ${nameErr ? 'text-red-600' : 'text-gray-400'}`}>
            {nameErr ? <><AlertCircle className="h-3 w-3 shrink-0" /> {nameErr}</> : 'The name printed on the document (2–80 characters)'}
          </p>
        </div>
      )}

      {!isGst && (
        <div>
          <label htmlFor={numberId} className={labelClassName}>
            Registration No.{numberRequired ? star : optional}
          </label>
          <input
            id={numberId}
            data-testid="gov-registration-number"
            className={`${inputClassName} ${stateClassName} ${numberErr ? errCls : ''}`}
            placeholder={NUMBER_PLACEHOLDER[type]}
            maxLength={NUMBER_MAX_LEN[type]}
            inputMode={type === 'GOVREG_FSSAI_LICENSE' ? 'numeric' : undefined}
            autoCapitalize="characters"
            value={number}
            onChange={handleNumberChange}
            onBlur={() => setTouched((t) => ({ ...t, number: true }))}
            disabled={locked}
            readOnly={locked}
            aria-required={numberRequired}
            aria-invalid={!!numberErr}
            aria-describedby={numberHintId}
          />
          <p id={numberHintId} role={numberErr ? 'alert' : undefined}
            className={`text-[11px] mt-1 flex items-center gap-1 ${numberErr ? 'text-red-600' : 'text-gray-400'}`}>
            {numberErr ? <><AlertCircle className="h-3 w-3 shrink-0" /> {numberErr}</> : NUMBER_HINT[type]}
          </p>
        </div>
      )}
    </div>
  );
}
