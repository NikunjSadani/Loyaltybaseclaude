'use client';

/** "Verifying Access" → "Access Granted!" (1.5 s, then on to the wheel) or "Access Denied". */
import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { motion } from 'framer-motion';
import { CheckCircle, Loader2, Shield, XCircle } from 'lucide-react';
import { FloatingSparkles, GlowBlob } from './effects';
import { SpinLogo } from './SpinRoot';
import styles from './spin.module.css';

/** "Verifying Access" stays at least this long, as in the original, however fast the answer comes. */
const MIN_CHECKING_MS = 2000;
const GRANTED_MS = 1500;

export interface AuthorizationScreenProps {
  status: 'checking' | 'authorized' | 'unauthorized';
  /** Left out when the mobile has several outlets and none is chosen yet. */
  participantName?: string;
  /** Called once, after "Access Granted!" has been shown. */
  onContinue: () => void;
}

export function AuthorizationScreen({ status, participantName, onContinue }: AuthorizationScreenProps) {
  const [minimumPassed, setMinimumPassed] = useState(false);
  const shown = minimumPassed ? status : 'checking';

  const latestContinue = useRef(onContinue);
  useEffect(() => {
    latestContinue.current = onContinue;
  });

  useEffect(() => {
    const timer = setTimeout(() => setMinimumPassed(true), MIN_CHECKING_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (shown !== 'authorized') return;
    const timer = setTimeout(() => latestContinue.current(), GRANTED_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  const popIn = {
    initial: { scale: 0 },
    animate: { scale: 1 },
    transition: { type: 'spring', stiffness: 200 },
    className: styles.accessResult,
  } as const;

  return (
    <div className={clsx(styles.screen, styles.centred, styles.accessScreen)}>
      <div className={styles.backdrop} aria-hidden="true">
        <GlowBlob className={styles.accessBlobA} color="color-mix(in srgb, var(--spin-accent) 40%, transparent)" scale={[1, 1.3, 1]} seconds={3} />
        <GlowBlob className={styles.accessBlobB} color="rgba(255, 255, 255, 0.2)" scale={[1.2, 1, 1.2]} seconds={4} />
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
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.5 }}
        className={styles.column}
      >
        <div className={clsx(styles.card, styles.messageCard)} role="status">
          {shown === 'checking' && (
            <>
              <motion.div
                animate={{ rotate: 360 }}
                transition={{ duration: 2, repeat: Infinity, ease: 'linear' }}
                className={clsx(styles.bigIcon, styles.bigIconPrimary)}
              >
                <Shield width={56} height={56} aria-hidden="true" />
              </motion.div>
              <h1 className={styles.messageTitle}>Verifying Access</h1>
              <p className={clsx(styles.messageText, styles.accessWait)}>
                Please wait while we verify your authorization...
              </p>
              <Loader2 width={40} height={40} className={clsx(styles.turning, styles.primaryText)} aria-hidden="true" />
            </>
          )}

          {shown === 'authorized' && (
            <motion.div {...popIn}>
              <div className={clsx(styles.bigIcon, styles.bigIconGranted)}>
                <CheckCircle width={56} height={56} aria-hidden="true" />
              </div>
              <h1 className={clsx(styles.messageTitle, styles.grantedText)}>Access Granted!</h1>
              <p className={clsx(styles.messageText, styles.lastText)}>
                {participantName ? `Welcome, ${participantName}!` : 'Welcome!'} Redirecting you...
              </p>
            </motion.div>
          )}

          {shown === 'unauthorized' && (
            <motion.div {...popIn}>
              <div className={clsx(styles.bigIcon, styles.bigIconDenied)}>
                <XCircle width={56} height={56} aria-hidden="true" />
              </div>
              <h1 className={clsx(styles.messageTitle, styles.deniedText)}>Access Denied</h1>
              <p className={clsx(styles.messageText, styles.lastText)}>
                Sorry, you are not authorized to participate in this campaign.
              </p>
            </motion.div>
          )}
        </div>
      </motion.div>
    </div>
  );
}
