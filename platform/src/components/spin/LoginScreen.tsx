'use client';

/** Sign-in for the campaign link: mobile number and terms, then the 6-digit code. */
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import clsx from 'clsx';
import { motion } from 'framer-motion';
import { Check, Gift, KeyRound, Loader2, Phone } from 'lucide-react';
import { FloatingSparkles, GlowBlob } from './effects';
import { toTenDigits } from './format';
import { SpinLogo, useSpin, useStartAtTop } from './SpinRoot';
import { SpinPopup, useFadingOut } from './SpinPopup';
import { errorKind, errorText } from './types';
import styles from './spin.module.css';

const OTP_LENGTH = 6;

export interface LoginScreenProps {
  /** The campaign's own terms. */
  terms: { title: string; content: ReactNode };
  /**
   * Sends the code to a 10-digit mobile. Reject with a `SpinScreenError`: `not-listed`, `rate-limited`, `network`, or
   * `other`.
   */
  onSendOtp: (mobile: string) => Promise<void>;
  /**
   * Checks the code; when it resolves the parent shows the next page. `not-listed` goes back to the mobile step;
   * anything other than `rate-limited` and `network` counts as a wrong code.
   */
  onVerifyOtp: (mobile: string, otp: string) => Promise<void>;
}

export function LoginScreen({ terms, onSendOtp, onVerifyOtp }: LoginScreenProps) {
  const { notify, dismiss } = useSpin();
  const uid = useId();
  const [phone, setPhone] = useState('');
  const [mobile, setMobile] = useState('');
  const [otp, setOtp] = useState('');
  const [step, setStep] = useState<'phone' | 'otp'>('phone');
  const [isLoading, setIsLoading] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [showTerms, setShowTerms] = useState(false);
  const busy = useRef(false);
  const termsPopup = useFadingOut(showTerms || null, 'terms');

  useStartAtTop(step);

  const problem = (title: string, description: string) => notify({ title, description, problem: true });

  /** Runs one request at a time and shows the waiting state meanwhile. */
  const run = async (work: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setIsLoading(true);
    try {
      await work();
    } finally {
      busy.current = false;
      setIsLoading(false);
    }
  };

  const sendOtp = (e: FormEvent) => {
    e.preventDefault();
    const digits = toTenDigits(phone);
    if (!digits) {
      problem('Invalid phone', 'Please enter a valid 10-digit phone number');
      return;
    }
    if (!agreed) return;
    void run(async () => {
      try {
        await onSendOtp(digits);
        setMobile(digits);
        setOtp('');
        setStep('otp');
        notify({ title: 'OTP Sent', description: `Check your phone (+91${digits}) for the verification code` });
      } catch (err) {
        const kind = errorKind(err);
        if (kind === 'page-shown') return;
        if (kind === 'rate-limited')
          problem('Too many requests', errorText(err, 'Please wait a few minutes before requesting another OTP.'));
        else if (kind === 'network') problem('Network error', "Couldn't reach the server. Please try again.");
        else if (kind === 'not-listed')
          problem('Could not send OTP', errorText(err, "We couldn't find your registration for this number."));
        else problem(kind ? 'Could not send OTP' : 'Error', errorText(err, 'Failed to send OTP'));
      }
    });
  };

  const verifyOtp = (e: FormEvent) => {
    e.preventDefault();
    if (otp.length < OTP_LENGTH) {
      problem('Invalid OTP', 'Please enter the 6-digit code');
      return;
    }
    void run(async () => {
      try {
        await onVerifyOtp(mobile, otp);
      } catch (err) {
        const kind = errorKind(err);
        if (kind === 'page-shown') return;
        if (kind === 'not-listed') {
          setOtp('');
          setStep('phone');
          problem('Not registered', errorText(err, "We couldn't find your registration for this campaign."));
        } else if (kind === 'rate-limited')
          problem('Too many attempts', errorText(err, 'Please wait a few minutes before trying again.'));
        else if (kind === 'network') problem('Network error', 'Network error, please try again');
        else problem('Verification failed', errorText(err, 'Invalid OTP'));
      }
    });
  };

  const changePhone = () => {
    dismiss();
    setStep('phone');
    setOtp('');
  };

  const closeTerms = () => setShowTerms(false);

  return (
    <div className={clsx(styles.screen, styles.centred, styles.loginScreen)}>
      <div className={styles.backdrop} aria-hidden="true">
        <GlowBlob
          className={styles.loginBlobA}
          color="color-mix(in srgb, var(--spin-accent) 40%, transparent)"
          scale={[1, 1.3, 1]}
          opacity={[0.4, 0.6, 0.4]}
          seconds={5}
        />
        <GlowBlob
          className={styles.loginBlobB}
          color="rgba(255, 255, 255, 0.2)"
          scale={[1.2, 1, 1.2]}
          opacity={[0.3, 0.5, 0.3]}
          seconds={6}
        />
        <FloatingSparkles
          count={15}
          color="color-mix(in srgb, var(--spin-accent) 60%, transparent)"
          size={16}
          rise={20}
          opacity={[0.3, 0.8]}
          scale={1.2}
        />
      </div>

      <SpinLogo />

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
        className={styles.column}
      >
        <div className={styles.card}>
          <div className={styles.loginHeader}>
            <motion.div
              initial={{ scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ delay: 0.2, type: 'spring', stiffness: 200 }}
              className={clsx(styles.bigIcon, styles.bigIconPrimary, styles.loginIcon)}
            >
              <Gift width={56} height={56} aria-hidden="true" />
            </motion.div>
            <h1 className={clsx(styles.cardTitle, styles.loginTitle)}>Spin the Wheel</h1>
            <p className={styles.cardDescription}>
              {step === 'phone' ? 'Enter your phone number to get started!' : 'Enter the OTP sent to your phone'}
            </p>
          </div>

          {step === 'phone' ? (
            <form onSubmit={sendOtp} noValidate className={styles.loginForm}>
              <div className={styles.field}>
                <label htmlFor={`${uid}-phone`}>Phone Number</label>
                <div className={styles.inputBox}>
                  <Phone className={styles.inputIcon} width={20} height={20} aria-hidden="true" />
                  <input
                    id={`${uid}-phone`}
                    type="tel"
                    autoComplete="tel"
                    placeholder="+91 XXXXX XXXXX"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className={clsx(styles.input, styles.inputTall)}
                  />
                </div>
              </div>
              <div className={styles.termsRow}>
                <CheckboxPrimitive.Root
                  id={`${uid}-terms`}
                  checked={agreed}
                  onCheckedChange={(checked) => setAgreed(checked === true)}
                  className={styles.checkbox}
                >
                  <CheckboxPrimitive.Indicator className={styles.checkboxTick}>
                    <Check width={16} height={16} />
                  </CheckboxPrimitive.Indicator>
                </CheckboxPrimitive.Root>
                <label htmlFor={`${uid}-terms`}>
                  I agree to the{' '}
                  <button type="button" onClick={() => setShowTerms(true)} className={styles.termsLink}>
                    Terms &amp; Conditions
                  </button>
                </label>
              </div>
              <button
                type="submit"
                disabled={isLoading || !agreed}
                className={clsx(styles.button, styles.buttonPrimary, styles.buttonLarge)}
              >
                {isLoading ? (
                  <>
                    <Loader2 className={clsx(styles.iconBefore, styles.turning)} aria-hidden="true" />
                    Sending OTP...
                  </>
                ) : (
                  'Send OTP'
                )}
              </button>
            </form>
          ) : (
            <form onSubmit={verifyOtp} noValidate className={styles.loginForm}>
              <div className={styles.otpField}>
                <label htmlFor={`${uid}-otp`}>Verification Code</label>
                {/* One real field lies unseen over the six boxes, so typing, pasting and SMS autofill all work. */}
                <div className={styles.otpBox}>
                  <input
                    id={`${uid}-otp`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, OTP_LENGTH))}
                    aria-describedby={`${uid}-sent`}
                    className={styles.otpInput}
                  />
                  {Array.from({ length: OTP_LENGTH }, (_, i) => (
                    <div
                      key={i}
                      aria-hidden="true"
                      className={clsx(styles.otpSlot, i === Math.min(otp.length, OTP_LENGTH - 1) && styles.otpSlotActive)}
                    >
                      {otp[i] ?? <span className={styles.otpCaret} />}
                    </div>
                  ))}
                </div>
                <p id={`${uid}-sent`}>Sent to {phone}</p>
              </div>
              <button
                type="submit"
                disabled={isLoading || otp.length < OTP_LENGTH}
                className={clsx(styles.button, styles.buttonPrimary, styles.buttonLarge)}
              >
                {isLoading ? (
                  <>
                    <Loader2 className={clsx(styles.iconBefore, styles.turning)} aria-hidden="true" />
                    Verifying...
                  </>
                ) : (
                  <>
                    <KeyRound className={styles.iconBefore} aria-hidden="true" />
                    Verify OTP
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={changePhone}
                disabled={isLoading}
                className={clsx(styles.button, styles.buttonGhost)}
              >
                Change phone number
              </button>
            </form>
          )}
        </div>
      </motion.div>

      {termsPopup.shown && (
        <SpinPopup variant="terms" closing={termsPopup.closing} titleId={`${uid}-terms-title`} onClose={closeTerms} closeButton>
          <h2 id={`${uid}-terms-title`} className={styles.termsTitle}>
            {terms.title}
          </h2>
          <div className={styles.termsText}>{terms.content}</div>
        </SpinPopup>
      )}
    </div>
  );
}
