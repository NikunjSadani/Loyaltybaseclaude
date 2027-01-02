'use client';

/** The last page, for a winner who sent their details and for an outlet that used every spin without a win. */
import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { motion } from 'framer-motion';
import { CheckCircle2, Frown, LogOut, PartyPopper } from 'lucide-react';
import { Confetti, FloatingSparkles, GlowBlob } from './effects';
import { SpinLogo, useSpin } from './SpinRoot';
import { errorText, type DeliverySummary } from './types';
import styles from './spin.module.css';

export interface ThankYouScreenProps {
  /** True only for a winner whose details are saved: the page promises delivery. */
  won: boolean;
  participantName: string;
  /** Winners only. Left out, the "Delivery Details" box is hidden. */
  delivery?: DeliverySummary | null;
  onExit: () => void | Promise<void>;
}

export function ThankYouScreen({ won, participantName, delivery, onExit }: ThankYouScreenProps) {
  const { notify } = useSpin();
  const [confettiDone, setConfettiDone] = useState(false);
  const exiting = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setConfettiDone(true), 4000);
    return () => clearTimeout(timer);
  }, []);

  const exit = async () => {
    if (exiting.current) return;
    exiting.current = true;
    try {
      await onExit();
    } catch (err) {
      notify({ title: 'Error', description: errorText(err, 'Please try again.'), problem: true });
    } finally {
      exiting.current = false;
    }
  };

  const rise = (delay: number) => ({
    initial: { opacity: 0, y: 10 },
    animate: { opacity: 1, y: 0 },
    transition: { delay },
  });

  return (
    <div className={clsx(styles.screen, styles.centred, styles.thankScreen)}>
      {won && !confettiDone && <Confetti count={60} />}

      <div className={styles.backdrop} aria-hidden="true">
        <GlowBlob className={styles.thankBlobA} color="color-mix(in srgb, var(--spin-accent) 40%, transparent)" scale={[1, 1.3, 1]} seconds={4} />
        <GlowBlob className={styles.thankBlobB} color="rgba(255, 255, 255, 0.2)" scale={[1.2, 1, 1.2]} seconds={5} />
        <FloatingSparkles
          count={15}
          color="color-mix(in srgb, var(--spin-accent) 70%, transparent)"
          size={20}
          rise={25}
          opacity={[0.3, 0.9]}
          scale={1.2}
        />
      </div>

      <SpinLogo />

      <motion.div
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.5 }}
        className={styles.column}
      >
        <div className={clsx(styles.card, styles.messageCard)}>
          <motion.div
            initial={{ scale: 0, rotate: -180 }}
            animate={{ scale: 1, rotate: 0 }}
            transition={{ delay: 0.2, type: 'spring', stiffness: 150 }}
            className={clsx(styles.bigIcon, won ? styles.bigIconPrimary : styles.bigIconMuted)}
          >
            {won ? (
              <CheckCircle2 width={56} height={56} aria-hidden="true" />
            ) : (
              <Frown width={56} height={56} aria-hidden="true" />
            )}
          </motion.div>

          {won && (
            <motion.div {...rise(0.4)} className={styles.successLine}>
              <PartyPopper width={28} height={28} aria-hidden="true" />
              <span>SUCCESS!</span>
              <PartyPopper width={28} height={28} aria-hidden="true" />
            </motion.div>
          )}

          <motion.h1 {...rise(0.5)} className={styles.messageTitle}>
            {won ? `Thank You, ${delivery?.name || participantName}!` : 'Thank You for Playing!'}
          </motion.h1>

          <motion.p {...rise(0.6)} className={styles.messageText}>
            {won
              ? 'Your details have been submitted successfully. Your prize will be delivered to you soon!'
              : "You didn't win a prize this time, but thank you for participating. Better luck next time!"}
          </motion.p>

          {won && delivery && (
            <motion.div {...rise(0.7)} className={styles.delivery}>
              <h2>Delivery Details</h2>
              <p>
                <strong>Name:</strong> {delivery.name}
              </p>
              {delivery.phone && (
                <p>
                  <strong>Phone:</strong> {delivery.phone}
                </p>
              )}
              <p>
                <strong>Address:</strong> {delivery.address}
              </p>
            </motion.div>
          )}

          <motion.div {...rise(0.8)} className={styles.fullWidth}>
            <button type="button" onClick={exit} className={clsx(styles.button, styles.buttonLarge, styles.buttonOutline)}>
              <LogOut className={styles.iconBefore} aria-hidden="true" />
              Exit
            </button>
          </motion.div>
        </div>
      </motion.div>

      <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 1 }} className={styles.supportLine}>
        For any queries, contact our support team.
      </motion.p>
    </div>
  );
}
