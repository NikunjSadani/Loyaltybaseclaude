'use client';

/** "I agree to the Terms & Conditions" with its popup: the same at sign-in, on the wheel page and on the claim form. */
import { useId, useState, type ReactNode } from 'react';
import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import { Check } from 'lucide-react';
import { SpinPopup, useFadingOut } from './SpinPopup';
import styles from './spin.module.css';

export interface SpinTerms {
  title: string;
  content: ReactNode;
}

/** Given to a screen whose button needs the tick first. The parent keeps the tick, and never sets it by itself. */
export interface TermsRequest {
  terms: SpinTerms;
  agreed: boolean;
  onAgree: (agreed: boolean) => void;
  /** Others were agreed to before: says so above the tick. */
  changed?: boolean;
}

/** `popup` goes outside the card or area with the `row`: those move, and a popup inside would be placed by them. */
export function useTermsTick(request: TermsRequest | null): { row: ReactNode; popup: ReactNode; markMissing: () => void } {
  const uid = useId();
  const [open, setOpen] = useState(false);
  /** The button was pressed without the tick: screen readers then find the tick marked as the problem. */
  const [missing, setMissing] = useState(false);
  const markMissing = () => setMissing(true);
  const { shown, closing } = useFadingOut(open || null, 'terms');
  if (!request) return { row: null, popup: null, markMissing };
  const { terms, agreed, onAgree, changed } = request;
  return {
    markMissing,
    row: (
      <>
        {changed && <p id={`${uid}-terms-changed`} className={styles.termsChanged}>The Terms &amp; Conditions have changed.</p>}
        <div className={styles.termsRow}>
          <CheckboxPrimitive.Root
            id={`${uid}-terms`}
            checked={agreed}
            onCheckedChange={(checked) => {
              setMissing(false);
              onAgree(checked === true);
            }}
            aria-invalid={(missing && !agreed) || undefined}
            aria-describedby={changed ? `${uid}-terms-changed` : undefined}
            className={styles.checkbox}
          >
            <CheckboxPrimitive.Indicator className={styles.checkboxTick}>
              <Check width={16} height={16} />
            </CheckboxPrimitive.Indicator>
          </CheckboxPrimitive.Root>
          <label htmlFor={`${uid}-terms`}>
            I agree to the{' '}
            <button type="button" onClick={() => setOpen(true)} className={styles.termsLink}>
              Terms &amp; Conditions
            </button>
          </label>
        </div>
      </>
    ),
    popup: shown && (
      <SpinPopup variant="terms" closing={closing} titleId={`${uid}-terms-title`} onClose={() => setOpen(false)} closeButton>
        <h2 id={`${uid}-terms-title`} className={styles.termsTitle}>
          {terms.title}
        </h2>
        <div className={styles.termsText}>{terms.content}</div>
      </SpinPopup>
    ),
  };
}
