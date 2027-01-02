'use client';

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { motion } from 'framer-motion';
import { X } from 'lucide-react';
import { useSpin } from './SpinRoot';
import styles from './spin.module.css';

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

const FADE_MS = { result: 300, terms: 200 } as const;

/** Well after the fade-in. From then on the popup is fully drawn, also when that animation was stopped or never ran. */
const THERE_MS = 1000;

/**
 * Keeps a closed popup on the page while it fades out: `shown` is what to draw, `closing` whether it is on its way out.
 *
 * Not framer-motion's AnimatePresence. That removes a popup only when its fade reports that it finished, and an animation
 * that is stopped before its end never reports (see the note in motion-dom's animation-state). A popup closed in the
 * instant it opened then stayed for good and covered the wheel. A timer always ends.
 */
export function useFadingOut<T>(wanted: T | null, variant: keyof typeof FADE_MS = 'result'): { shown: T | null; closing: boolean } {
  const [last, setLast] = useState<T | null>(wanted);
  if (wanted !== null && wanted !== last) setLast(wanted);
  const closing = wanted === null && last !== null;
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setLast(null), FADE_MS[variant]);
    return () => clearTimeout(timer);
  }, [closing, variant]);
  return { shown: wanted ?? last, closing };
}

function giveBack(to: RefObject<HTMLElement | null>): void {
  const element = to.current;
  to.current = null;
  if (element && document.contains(element)) element.focus();
}

export interface SpinPopupProps {
  titleId: string;
  /** From `useFadingOut`: fades out, and is already gone for the keyboard and screen readers. */
  closing: boolean;
  /** Closes the popup. Leave out for a popup that only its own button may leave. */
  onClose?: () => void;
  /** Shows the X in the corner. */
  closeButton?: boolean;
  /** `terms` is the wide, scrolling one. */
  variant?: 'result' | 'terms';
  /** Gets the keyboard focus back when the popup closes; otherwise whatever had it before. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/**
 * A popup over the whole screen (inside the partner portal: over the space between its bars). The keyboard focus moves in
 * (to the element marked `data-autofocus`), stays in, and goes back when it closes. Escape does the same as the X.
 */
export function SpinPopup({ titleId, closing, onClose, closeButton, variant = 'result', returnFocusRef, children }: SpinPopupProps) {
  const { layer } = useSpin();
  const cardRef = useRef<HTMLDivElement>(null);

  const returnTo = useRef<HTMLElement | null>(null);

  const [isThere, setIsThere] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsThere(true), THERE_MS);
    return () => clearTimeout(timer);
  }, []);
  const there = isThere && !closing && styles.popupThere;

  // A layout effect: the focus is inside from the moment the popup is there, so an instant Escape or Enter reaches it.
  useLayoutEffect(() => {
    if (closing) {
      // Here and not in a clean-up: React puts the focus back on the popup after those, while it is still on the page.
      giveBack(returnTo);
      return;
    }
    returnTo.current = returnFocusRef?.current ?? (document.activeElement as HTMLElement | null);
    const card = cardRef.current;
    (card?.querySelector<HTMLElement>('[data-autofocus]') ?? card)?.focus();
  }, [closing, returnFocusRef]);
  // The whole screen went while the popup was open.
  useLayoutEffect(() => () => giveBack(returnTo), []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose?.();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = Array.from(cardRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === cardRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const terms = variant === 'terms';
  const small = { scale: terms ? 0.95 : 0.8, opacity: 0 };
  const popup = (
    // Still takes taps while it fades, so that a double tap on its button cannot reach SPIN NOW underneath.
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: closing ? 0 : 1 }}
      aria-hidden={closing || undefined}
      transition={terms ? { duration: 0.2 } : undefined}
      className={clsx(terms ? styles.termsOverlay : styles.overlay, there)}
      onClick={terms ? (e) => e.target === e.currentTarget && onClose?.() : undefined}
    >
      <motion.div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        initial={small}
        animate={closing ? small : { scale: 1, opacity: 1 }}
        transition={terms ? { duration: 0.2 } : undefined}
        className={clsx(terms ? styles.termsCard : styles.popupCard, there)}
      >
        {closeButton && (
          <div className={terms ? styles.termsClose : styles.popupCloseRow}>
            <button type="button" onClick={onClose} aria-label="Close" className={styles.popupClose}>
              <X width={terms ? 16 : 20} height={terms ? 16 : 20} />
            </button>
          </div>
        )}
        {children}
      </motion.div>
    </motion.div>
  );
  return layer ? createPortal(popup, layer) : popup;
}
