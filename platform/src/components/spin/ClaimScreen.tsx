'use client';

/** The claim form (the original's KycScreen): PAN card photo, PAN, name, phone, address. */
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import * as SelectPrimitive from '@radix-ui/react-select';
import clsx from 'clsx';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowRight,
  Building,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Hash,
  Loader2,
  MapPin,
  Phone,
  User,
  X,
  type LucideIcon,
} from 'lucide-react';
import { FloatingSparkles, GlowBlob } from './effects';
import { toTenDigits } from './format';
import { INDIAN_STATES, matchState } from './indian-states';
import { SpinLogo, useSpin } from './SpinRoot';
import { useTermsTick, type TermsRequest } from './TermsTick';
import { errorKind, errorText, type ClaimDetails, type ClaimPrefill } from './types';
import styles from './spin.module.css';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

/** The types the server takes. Some phones and browsers give HEIC no type, or a general one; then the name decides. */
function isPhoto(file: File): boolean {
  if (file.type && file.type !== 'application/octet-stream') return /^image\/(jpe?g|png|webp|hei[cf])$/i.test(file.type);
  return /\.(jpe?g|png|webp|hei[cf])$/i.test(file.name);
}

/** `optional`: one is on file and may be replaced; left empty, it is kept. */
export type PanAsk = 'required' | 'optional' | 'no';

export interface ClaimScreenProps {
  /** Values to start with, e.g. from the outlet's registration. Read once, when the form opens. */
  prefill?: ClaimPrefill;
  /** False hides PAN, the PAN photo and the forfeiture warning. Default true. */
  askForPan?: boolean;
  /** Set these to ask for only one of the two, or to let one on file be replaced. Default: as `askForPan`. */
  panNumberAsk?: PanAsk;
  panPhotoAsk?: PanAsk;
  /** False hides the phone number (the outlet's registered mobile is used). Default true. */
  askForPhone?: boolean;
  /** The outlet still has to agree to the terms: shows the tick above Submit Details, which does not send without it. */
  terms?: TermsRequest | null;
  /** Shown above the form, e.g. the chosen gift or why the details were sent back. */
  intro?: ReactNode;
  /** What `onDraft` last gave, to go on with it. Read once, when the form opens. */
  draft?: ClaimDraft | null;
  /** Told about every change, so that the parent can bring the form back after another page took its place. */
  onDraft?: (draft: ClaimDraft) => void;
  /** Resolves once saved; the parent then shows the thank-you page. */
  onSubmit: (details: ClaimDetails) => Promise<void>;
}

type FieldName = 'fullName' | 'phone' | 'pan' | 'addressLine1' | 'addressLine2' | 'city' | 'state' | 'pincode';
type FormValues = Record<FieldName, string>;
type ProblemField = FieldName | 'photo';

/** An unfinished form. It holds PAN details: keep it in memory only. */
export interface ClaimDraft {
  values: FormValues;
  photo: File | null;
  /** What the form started from, to see later which details the server has changed since. */
  prefill: ClaimPrefill;
}

interface Problem {
  field: ProblemField;
  title: string;
  description: string;
}

const cleanPan = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
const cleanPincode = (value: string) => value.replace(/\D/g, '').slice(0, 6);

function startingValues(p: ClaimPrefill): FormValues {
  const phone = p.phone ?? '';
  return {
    fullName: p.fullName ?? '',
    phone: toTenDigits(phone) ?? phone,
    pan: cleanPan(p.pan ?? ''),
    addressLine1: p.addressLine1 ?? '',
    addressLine2: p.addressLine2 ?? '',
    city: p.city ?? '',
    state: matchState(p.state),
    pincode: cleanPincode(p.pincode ?? ''),
  };
}

/** What was typed, except where the server's own details have changed since. */
function resumedValues(draft: ClaimDraft, prefill: ClaimPrefill): FormValues {
  const before = startingValues(draft.prefill);
  const now = startingValues(prefill);
  const values = { ...draft.values };
  for (const field of Object.keys(now) as FieldName[]) if (now[field] !== before[field]) values[field] = now[field];
  // The server keeps both address lines as one.
  if (now.addressLine1 !== before.addressLine1) values.addressLine2 = now.addressLine2;
  return values;
}

/** Whether leaving the form would lose something. */
export function isDraftChanged({ values, photo, prefill }: ClaimDraft): boolean {
  const before = startingValues(prefill);
  return photo !== null || (Object.keys(before) as FieldName[]).some((field) => values[field] !== before[field]);
}

/** The first thing wrong with the form, in the original's order and wording. */
function findProblem(
  v: FormValues,
  photo: File | null,
  ask: { phone: boolean; number: PanAsk; photo: PanAsk },
): Problem | null {
  if (!v.fullName.trim())
    return { field: 'fullName', title: 'Full name required', description: 'Please enter your full name' };
  if (ask.phone && !toTenDigits(v.phone))
    return { field: 'phone', title: 'Invalid phone number', description: 'Phone number must be exactly 10 digits' };
  if ((ask.number === 'required' || (ask.number === 'optional' && v.pan)) && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(v.pan))
    return { field: 'pan', title: 'Invalid PAN number', description: 'Enter a valid 10-character PAN (e.g. ABCDE1234F).' };
  if (!v.addressLine1.trim())
    return { field: 'addressLine1', title: 'Address required', description: 'Please enter Address Line 1' };
  if (!v.city.trim()) return { field: 'city', title: 'City required', description: 'Please enter your city' };
  if (!v.state) return { field: 'state', title: 'State required', description: 'Please select your state' };
  if (!/^\d{6}$/.test(v.pincode))
    return { field: 'pincode', title: 'Invalid pincode', description: 'Pincode must be exactly 6 digits' };
  if (v.pincode.startsWith('0'))
    return { field: 'pincode', title: 'Invalid pincode', description: 'A pincode cannot start with 0' };
  if (ask.photo === 'required' && !photo)
    return {
      field: 'photo',
      title: 'PAN card image required',
      description: 'Please upload a clear photo of your PAN card.',
    };
  return null;
}

/** What the warning asks for, when at least one of the two is required. */
function panWarning(numberNeeded: boolean, photoNeeded: boolean): string {
  if (numberNeeded && photoNeeded)
    return 'Please enter your PAN number and upload a clear photo of your PAN card. If your PAN number and PAN card are not submitted, your prize will be forfeited.';
  return numberNeeded
    ? 'Please enter your PAN number. If your PAN number is not submitted, your prize will be forfeited.'
    : 'Please upload a clear photo of your PAN card. If your PAN card is not submitted, your prize will be forfeited.';
}

export function ClaimScreen({
  prefill,
  askForPan = true,
  panNumberAsk = askForPan ? 'required' : 'no',
  panPhotoAsk = askForPan ? 'required' : 'no',
  askForPhone = true,
  terms = null,
  intro,
  draft = null,
  onDraft,
  onSubmit,
}: ClaimScreenProps) {
  const { container, insets, notify, dismiss } = useSpin();
  const photoLabel = panPhotoAsk === 'optional' ? 'New PAN card photo (leave empty to keep the one we have)' : 'Upload PAN Card *';
  const numberLabel = panNumberAsk === 'optional' ? 'New PAN number (leave empty to keep the one we have)' : 'PAN Number *';
  const uid = useId();
  const termsTick = useTermsTick(terms);
  const [startedFrom] = useState<ClaimPrefill>(prefill ?? {});
  const [values, setValues] = useState(() => (draft ? resumedValues(draft, startedFrom) : startingValues(startedFrom)));
  const [photo, setPhoto] = useState<File | null>(draft?.photo ?? null);
  const [preview, setPreview] = useState<string | null>(null);
  const [problemField, setProblemField] = useState<ProblemField | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitting = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!photo) return;
    const reader = new FileReader();
    let current = true;
    reader.onload = () => current && setPreview(reader.result as string);
    reader.readAsDataURL(photo);
    return () => {
      current = false;
    };
  }, [photo]);

  const tellDraft = useRef(onDraft);
  useEffect(() => {
    tellDraft.current = onDraft;
  });
  useEffect(() => {
    tellDraft.current?.({ values, photo, prefill: startedFrom });
  }, [values, photo, startedFrom]);

  const idOf = (field: ProblemField) => `${uid}-${field}`;

  const set = (field: FieldName, value: string) => {
    setValues((prev) => ({ ...prev, [field]: value }));
    if (problemField === field) setProblemField(null);
  };

  const choosePhoto = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Cleared so that picking the same file again, after a refusal or a removal, still counts.
    e.target.value = '';
    if (!file) return;
    if (!isPhoto(file)) {
      notify({ title: 'Photo not accepted', description: 'Please choose a JPG, PNG, WEBP or HEIC photo of your PAN card.', problem: true });
      return;
    }
    if (file.size > MAX_PHOTO_BYTES) {
      notify({ title: 'File too large', description: 'Please upload an image under 5MB', problem: true });
      return;
    }
    dismiss(); // "Photo not accepted" and the like are about the photo before this one
    setPreview(null);
    setPhoto(file);
    if (problemField === 'photo') setProblemField(null);
  };

  const removePhoto = () => {
    setPhoto(null);
    setPreview(null);
    fileInput.current?.focus();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    const problem = findProblem(values, photo, { phone: askForPhone, number: panNumberAsk, photo: panPhotoAsk });
    setProblemField(problem?.field ?? null);
    if (problem) {
      notify({ title: problem.title, description: problem.description, problem: true });
      return;
    }
    if (terms && !terms.agreed) {
      termsTick.markMissing();
      notify({
        title: 'Please agree first',
        description: 'Please read the Terms & Conditions and tick the box above Submit Details.',
        problem: true,
      });
      return;
    }

    submitting.current = true;
    setIsSubmitting(true);
    dismiss();
    try {
      await onSubmit({
        fullName: values.fullName.trim(),
        phone: askForPhone ? (toTenDigits(values.phone) ?? values.phone) : null,
        pan: panNumberAsk === 'no' ? null : values.pan || null,
        panPhoto: panPhotoAsk === 'no' ? null : photo,
        addressLine1: values.addressLine1.trim(),
        addressLine2: values.addressLine2.trim(),
        city: values.city.trim(),
        state: values.state,
        pincode: values.pincode,
      });
    } catch (err) {
      if (errorKind(err) === 'page-shown') return;
      notify({ title: 'Error', description: errorText(err, 'Failed to submit'), problem: true });
    } finally {
      submitting.current = false;
      setIsSubmitting(false);
    }
  };

  const textField = (
    field: FieldName,
    label: string,
    Icon: LucideIcon,
    placeholder: string,
    options: {
      type?: string;
      inputMode?: 'numeric';
      clean?: (v: string) => string;
      className?: string;
      autoComplete?: string;
      maxLength?: number;
    } = {},
  ) => (
    <Field id={idOf(field)} label={label}>
      <div className={styles.inputBox}>
        <Icon className={styles.inputIcon} width={20} height={20} aria-hidden="true" />
        <input
          id={idOf(field)}
          type={options.type ?? 'text'}
          inputMode={options.inputMode}
          autoComplete={options.autoComplete}
          maxLength={options.maxLength}
          placeholder={placeholder}
          value={values[field]}
          onChange={(e) => set(field, options.clean ? options.clean(e.target.value) : e.target.value)}
          aria-invalid={problemField === field || undefined}
          className={clsx(styles.input, options.className)}
        />
      </div>
    </Field>
  );

  return (
    <div className={clsx(styles.screen, styles.centred, styles.claimScreen)}>
      <div className={styles.backdrop} aria-hidden="true">
        <GlowBlob className={styles.claimBlobA} color="color-mix(in srgb, var(--spin-accent) 30%, transparent)" scale={[1, 1.2, 1]} seconds={5} />
        <GlowBlob className={styles.claimBlobB} color="rgba(255, 255, 255, 0.2)" scale={[1.2, 1, 1.2]} seconds={6} />
        <FloatingSparkles
          count={10}
          color="color-mix(in srgb, var(--spin-accent) 60%, transparent)"
          size={16}
          rise={20}
          opacity={[0.3, 0.8]}
        />
      </div>

      <SpinLogo />

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
        className={styles.wideColumn}
      >
        <div className={clsx(styles.card, styles.claimCard)}>
          <div className={styles.claimHeader}>
            <h1 className={styles.cardTitle}>Claim Your Prize</h1>
            <p className={styles.cardDescription}>Complete your details to receive your reward</p>
          </div>
          <form onSubmit={submit} noValidate className={styles.claimForm}>
            {intro}

            {(panNumberAsk === 'required' || panPhotoAsk === 'required') && (
              <div className={styles.panWarning}>
                <p>
                  <AlertTriangle width={20} height={20} aria-hidden="true" />
                  PAN is required to claim your prize
                </p>
                <p>{panWarning(panNumberAsk === 'required', panPhotoAsk === 'required')}</p>
              </div>
            )}

            {panPhotoAsk !== 'no' && (
                <Field id={idOf('photo')} label={photoLabel}>
                  <input
                    ref={fileInput}
                    id={idOf('photo')}
                    type="file"
                    accept="image/*"
                    onChange={choosePhoto}
                    aria-invalid={problemField === 'photo' || undefined}
                    aria-describedby={`${uid}-photo-state`}
                    className={styles.fileInput}
                  />
                  {photo ? (
                    <div className={styles.photoPreview}>
                      {preview && (
                        // eslint-disable-next-line @next/next/no-img-element -- a picture still on this phone
                        <img src={preview} alt="PAN card preview" onError={() => setPreview(null)} />
                      )}
                      {/* Some phones' photo formats (HEIC) cannot be shown by the browser. */}
                      {!preview && <span className={styles.photoName}>{photo.name}</span>}
                      <button type="button" onClick={removePhoto} aria-label="Remove PAN card photo">
                        <X width={20} height={20} />
                      </button>
                    </div>
                  ) : (
                    <motion.label
                      htmlFor={idOf('photo')}
                      aria-hidden="true"
                      whileHover={{ scale: 1.01 }}
                      whileTap={{ scale: 0.99 }}
                      className={styles.photoPicker}
                    >
                      <span className={styles.photoPickerIcon}>
                        <Camera width={28} height={28} />
                      </span>
                      <span className={styles.photoPickerTitle}>Click to upload</span>
                      <span className={styles.photoPickerHint}>JPG, PNG up to 5MB</span>
                    </motion.label>
                  )}
                  <span id={`${uid}-photo-state`} className={styles.srOnly}>
                    {photo ? `Photo chosen: ${photo.name}` : 'JPG, PNG up to 5MB'}
                  </span>
                </Field>
            )}

            {panNumberAsk !== 'no' &&
              textField('pan', numberLabel, Hash, 'ABCDE1234F', {
                clean: cleanPan,
                className: styles.inputSpaced,
                autoComplete: 'off',
              })}

            {textField('fullName', 'Full Name *', User, 'Enter your full name', { autoComplete: 'name', maxLength: 120 })}
            {askForPhone &&
              textField('phone', 'Phone Number *', Phone, '+91 XXXXX XXXXX', { type: 'tel', autoComplete: 'tel' })}
            {textField('addressLine1', 'Address Line 1 *', MapPin, 'House/Flat No., Building, Street', {
              autoComplete: 'address-line1',
            })}
            {textField('addressLine2', 'Address Line 2', MapPin, 'Landmark, Area', { autoComplete: 'address-line2' })}

            <div className={styles.twoFields}>
              {textField('city', 'City *', Building, 'City', { autoComplete: 'address-level2', maxLength: 100 })}
              {textField('pincode', 'Pincode *', Hash, '6-digit pincode', {
                clean: cleanPincode,
                inputMode: 'numeric',
                autoComplete: 'postal-code',
              })}
            </div>

            <Field id={idOf('state')} label="State *">
              <SelectPrimitive.Root value={values.state} onValueChange={(v) => set('state', v)}>
                <SelectPrimitive.Trigger
                  id={idOf('state')}
                  aria-invalid={problemField === 'state' || undefined}
                  className={styles.select}
                >
                  <SelectPrimitive.Value placeholder="Select your state" />
                  <SelectPrimitive.Icon asChild>
                    <ChevronDown width={16} height={16} className={styles.selectArrow} />
                  </SelectPrimitive.Icon>
                </SelectPrimitive.Trigger>
                <SelectPrimitive.Portal container={container}>
                  <SelectPrimitive.Content
                    position="popper"
                    sideOffset={4}
                    collisionPadding={insets ?? undefined}
                    className={styles.selectMenu}
                  >
                    <SelectPrimitive.ScrollUpButton className={styles.selectScroll}>
                      <ChevronUp width={16} height={16} />
                    </SelectPrimitive.ScrollUpButton>
                    <SelectPrimitive.Viewport className={styles.selectViewport}>
                      {INDIAN_STATES.map((state) => (
                        <SelectPrimitive.Item key={state} value={state} className={styles.selectItem}>
                          <SelectPrimitive.ItemIndicator className={styles.selectTick}>
                            <Check width={16} height={16} />
                          </SelectPrimitive.ItemIndicator>
                          <SelectPrimitive.ItemText>{state}</SelectPrimitive.ItemText>
                        </SelectPrimitive.Item>
                      ))}
                    </SelectPrimitive.Viewport>
                    <SelectPrimitive.ScrollDownButton className={styles.selectScroll}>
                      <ChevronDown width={16} height={16} />
                    </SelectPrimitive.ScrollDownButton>
                  </SelectPrimitive.Content>
                </SelectPrimitive.Portal>
              </SelectPrimitive.Root>
            </Field>

            {terms && <div>{termsTick.row}</div>}

            <button
              type="submit"
              disabled={isSubmitting}
              className={clsx(styles.button, styles.buttonPrimary, styles.buttonLarge)}
            >
              {isSubmitting ? (
                <>
                  <Loader2 className={clsx(styles.iconBefore, styles.turning)} aria-hidden="true" />
                  Submitting...
                </>
              ) : (
                <>
                  Submit Details
                  <ArrowRight className={styles.iconAfter} aria-hidden="true" />
                </>
              )}
            </button>
          </form>
        </div>
      </motion.div>

      {termsTick.popup}
    </div>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}
