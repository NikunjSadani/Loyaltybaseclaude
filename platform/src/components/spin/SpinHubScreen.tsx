'use client';

/**
 * The wheel page. The parent decides the result (`onSpin`); this screen only turns the wheel to it.
 * Order and timing are the original wheel's: reply → 4 s turn → sound → 0.5 s → (win: 2 s confetti) → popup or next page.
 * Once the reply is in, the result always comes: no step waits for an animation, a sound or a hidden tab's timers alone.
 */
import { useEffect, useId, useRef, useState } from 'react';
import clsx from 'clsx';
import { motion, useAnimation } from 'framer-motion';
import { Award, Crown, Frown, Package, Sparkles, TrendingUp, X } from 'lucide-react';
import { Confetti, FloatingSparkles, GlowBlob } from './effects';
import { formatClosing } from './format';
import { playSpinSound } from './sounds';
import { SpinLogo, useSpin } from './SpinRoot';
import { SpinPopup, useFadingOut } from './SpinPopup';
import { useTermsTick, type TermsRequest } from './TermsTick';
import { tierVariables } from './theme';
import {
  errorKind,
  errorText,
  type SpinHistoryEntry,
  type SpinOutcome,
  type SpinRequest,
  type SpinResult,
  type SpinTierLook,
} from './types';
import { IDLE_ROTATION, targetRotation, WEDGES } from './wheel-maths';
import styles from './spin.module.css';

const TURN_MS = 4000;
/** How much later than its normal end a turn counts as over when the animation has not said so. */
const TURN_GRACE_MS = 500;

/**
 * Resolves after `ms`. Phones stop the timers of a hidden tab or a locked screen; then it resolves on coming back, once
 * `due` is over.
 */
function wait(ms: number, due = ms): Promise<void> {
  return new Promise((resolve) => {
    const from = Date.now();
    const end = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onReturn);
      resolve();
    };
    const onReturn = () => {
      if (document.visibilityState === 'visible' && Date.now() - from >= due) end();
    };
    const timer = setTimeout(end, ms);
    document.addEventListener('visibilitychange', onReturn);
  });
}

function newRequestKey(): string {
  // randomUUID exists only on https and localhost.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function isOutcome(value: unknown): value is SpinOutcome {
  const o = value as SpinOutcome | null | undefined;
  return (o?.result === 'win' || o?.result === 'lose') && Number.isInteger(o.spinsRemaining) && o.spinsRemaining >= 0;
}

type Popup = 'lose' | 'won' | 'no-spins' | 'not-active';

export interface SpinHubScreenProps {
  participantName: string;
  tier: SpinTierLook;
  spinsTotal: number;
  /**
   * Starting values. The screen then counts from each `onSpin` answer, after the wheel has stopped, so a result is never
   * given away early. To load new values from the server, give the screen a new `key`.
   */
  initialSpinsRemaining: number;
  initialHistory: SpinHistoryEntry[];
  /** The "Cases Purchased / Eligible" card is hidden when this is null or left out. 0 is shown. */
  casesPurchased?: number | string | null;
  /** Date or ISO text; shown in Indian time. */
  closesAt?: string | Date | null;
  /** Resolves to the server's answer. Reject with a `SpinScreenError` to choose what the outlet sees. */
  onSpin: (request: SpinRequest) => Promise<SpinOutcome>;
  /** The outlet still has to agree to the terms: shows the tick above SPIN NOW, which does not spin without it. */
  terms?: TermsRequest | null;
  /** The popup of a spin that leaves more spins is there: the wheel page may be loaded again from now on. */
  onResultShown?: () => void;
  /** A win exists and no spins are left: load the gifts and show the gift page. */
  onClaimReady: () => void | Promise<void>;
  /** All spins used without a win: show the thank-you page. */
  onFinishedWithoutWin: () => void;
  /** "Event Not Active" was closed: what is on the wheel page is no longer true, so show the campaign's page. */
  onNotActive?: () => void;
  /** "Exit" on the "No Spins Left" popup. */
  onExit: () => void | Promise<void>;
}

export function SpinHubScreen(props: SpinHubScreenProps) {
  const { participantName, tier, spinsTotal, casesPurchased, terms = null } = props;
  const { palette } = tier;
  const { notify } = useSpin();
  const wheel = useAnimation();
  const popupTitleId = useId();
  const termsTick = useTermsTick(terms);
  const mustAgree = terms !== null && !terms.agreed;

  const [remaining, setRemaining] = useState(props.initialSpinsRemaining);
  const [history, setHistory] = useState(props.initialHistory);
  const [isSpinning, setIsSpinning] = useState(false);
  const [openPopup, setPopup] = useState<Popup | null>(null);
  const { shown: popup, closing: popupClosing } = useFadingOut(openPopup);
  const [showConfetti, setShowConfetti] = useState(false);

  const buttonRef = useRef<HTMLButtonElement>(null);
  const rotation = useRef(IDLE_ROTATION);
  // A ref, not state: two taps in the same instant must not both get through.
  const lock = useRef(false);
  const exiting = useRef(false);
  const requestKey = useRef<string | null>(null);
  const claimFailed = useRef(false);
  const mounted = useRef(false);
  // A spin takes several seconds; at its end the parent's current callbacks are used, not those from the tap.
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const goToClaim = async () => {
    try {
      claimFailed.current = false;
      await latest.current.onClaimReady();
    } catch {
      // Remembered, so that the next tap tries again instead of telling a winner "No Spins Left".
      claimFailed.current = true;
      if (!mounted.current) return;
      notify({
        title: "Couldn't load prizes",
        description: 'Something went wrong loading your prizes. Please retry.',
        problem: true,
      });
    }
  };

  const showSpinProblem = async (err: unknown) => {
    switch (errorKind(err)) {
      case 'claim-ready':
        return goToClaim();
      case 'no-spins':
        return setPopup('no-spins');
      case 'not-active':
        return setPopup('not-active');
      case 'page-shown':
        return;
      default:
        notify({
          title: 'Unable to spin',
          description: errorText(err, 'Failed to complete the spin. Please try again.'),
          problem: true,
        });
    }
  };

  /** Turns the wheel. Its animation may never report its end (stopped, or never begun), so the time decides as well. */
  const turnTo = async (target: number) => {
    let reported = false;
    const turn = async () => {
      try {
        await wheel.start({ rotate: target, transition: { duration: TURN_MS / 1000, ease: [0.15, 0.6, 0.2, 1] } });
        reported = true;
      } catch {
        await new Promise<never>(() => undefined); // left to the time
      }
    };
    await Promise.race([turn(), wait(TURN_MS + TURN_GRACE_MS, TURN_MS)]);
    if (reported || !mounted.current) return;
    try {
      wheel.stop();
      wheel.set({ rotate: target });
    } catch {
      // Only the picture of the wheel: the result is shown all the same.
    }
  };

  const spin = async () => {
    if (lock.current) return;
    if (remaining > 0 && mustAgree) {
      termsTick.markMissing();
      notify({
        title: 'Please agree first',
        description: 'Please read the Terms & Conditions and tick the box above SPIN NOW.',
        problem: true,
      });
      return;
    }
    lock.current = true;
    try {
      if (remaining <= 0) {
        if (claimFailed.current) await goToClaim();
        else setPopup('no-spins');
        return;
      }

      setIsSpinning(true);
      requestKey.current ??= newRequestKey();

      let outcome: SpinOutcome;
      try {
        const answer: unknown = await latest.current.onSpin({ requestKey: requestKey.current });
        // An unreadable answer is a failure, never a "Try Again" result.
        if (!isOutcome(answer)) throw new Error('Unreadable spin answer');
        outcome = answer;
      } catch (err) {
        if (!mounted.current) return;
        setIsSpinning(false);
        await showSpinProblem(err); // the request key is kept for the retry
        return;
      }
      requestKey.current = null;
      if (!mounted.current) return;

      const target = targetRotation(rotation.current, outcome.result);
      await turnTo(target);
      if (!mounted.current) return;
      rotation.current = target;

      playSpinSound(outcome.result);
      setIsSpinning(false);
      const wonBefore = history.some((h) => h.result === 'win');
      setHistory((prev) => {
        const spinNumber = outcome.spinNumber ?? prev.length + 1;
        // A repeated request brings back a spin that may already be listed.
        return [...prev.filter((h) => h.spinNumber !== spinNumber), { spinNumber, result: outcome.result }];
      });
      setRemaining(outcome.spinsRemaining);

      await wait(500);
      if (!mounted.current) return;

      if (outcome.result === 'win') {
        setShowConfetti(true);
        await wait(2000);
        if (!mounted.current) return;
        setShowConfetti(false);
        if (outcome.spinsRemaining > 0) {
          setPopup('won');
          latest.current.onResultShown?.();
        } else await goToClaim();
      } else if (outcome.spinsRemaining > 0) {
        setPopup('lose');
        latest.current.onResultShown?.();
      } else {
        await wait(500);
        if (!mounted.current) return;
        if (wonBefore) await goToClaim();
        else latest.current.onFinishedWithoutWin();
      }
    } finally {
      lock.current = false;
    }
  };

  const exit = async () => {
    if (exiting.current) return;
    exiting.current = true;
    setPopup(null);
    try {
      await latest.current.onExit();
    } catch (err) {
      if (mounted.current) notify({ title: 'Error', description: errorText(err, 'Please try again.'), problem: true });
    } finally {
      exiting.current = false;
    }
  };

  const closePopup = () => setPopup(null);
  const closeNotActive = () => {
    closePopup();
    latest.current.onNotActive?.();
  };
  const closing = formatClosing(props.closesAt);
  const showCases = casesPurchased !== null && casesPurchased !== undefined && casesPurchased !== '';
  const TierIcon = palette.icon === 'crown' ? Crown : Award;
  const glow = (px: number, alpha: number) => `0 0 ${px}px rgba(${palette.wheelGlowRgb},${alpha})`;

  return (
    <div className={clsx(styles.screen, styles.hub, terms && styles.hubWithTerms, terms?.changed && styles.hubTermsChanged)} style={tierVariables(palette)}>
      <SpinLogo />
      {showConfetti && <Confetti count={80} />}
      {termsTick.popup}

      {(popup === 'lose' || popup === 'won') && (
        <SpinPopup key={popup} closing={popupClosing} titleId={popupTitleId} onClose={closePopup} closeButton returnFocusRef={buttonRef}>
          <ResultMessage kind={popup} spinsLeft={remaining} titleId={popupTitleId} onClose={closePopup} />
        </SpinPopup>
      )}
      {popup === 'not-active' && (
        <SpinPopup key="not-active" closing={popupClosing} titleId={popupTitleId} onClose={closeNotActive} returnFocusRef={buttonRef}>
          <div className={styles.popupIconSmall}>
            <X width={40} height={40} />
          </div>
          <h2 id={popupTitleId} className={styles.popupTitle}>
            Event Not Active
          </h2>
          <p className={styles.popupPlainText}>
            The event is currently not active or is over. Please try again later.
          </p>
          <button
            type="button"
            data-autofocus
            onClick={closeNotActive}
            className={clsx(styles.button, styles.buttonPrimary, styles.popupPlainButton)}
          >
            OK
          </button>
        </SpinPopup>
      )}
      {popup === 'no-spins' && (
        <SpinPopup key="no-spins" closing={popupClosing} titleId={popupTitleId} returnFocusRef={buttonRef}>
          <div className={styles.popupIconSmall}>
            <Frown width={40} height={40} />
          </div>
          <h2 id={popupTitleId} className={styles.popupTitle}>
            No Spins Left
          </h2>
          <p className={styles.popupPlainText}>You do not have any spins left. Thank you for playing!</p>
          <button
            type="button"
            data-autofocus
            onClick={exit}
            className={clsx(styles.button, styles.buttonPrimary, styles.popupPlainButton)}
          >
            Exit
          </button>
        </SpinPopup>
      )}

      <div className={styles.fixedBackdrop} aria-hidden="true">
        <GlowBlob className={styles.hubBlobA} color={palette.glowA} scale={[1, 1.3, 1]} opacity={[0.4, 0.7, 0.4]} seconds={4} />
        <GlowBlob className={styles.hubBlobB} color={palette.glowB} scale={[1.3, 1, 1.3]} opacity={[0.3, 0.6, 0.3]} seconds={5} />
        <GlowBlob className={styles.hubBlobC} color="rgba(255, 255, 255, 0.1)" scale={[1, 1.1, 1]} seconds={8} />
        {palette.sparkle && (
          <FloatingSparkles count={12} color={palette.sparkle} size={20} rise={15} opacity={[0.4, 1]} scale={1.3} />
        )}
      </div>

      <motion.div initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }} className={styles.hubHeader}>
        <div className={clsx(styles.card, styles.hubCard)}>
          <div className={clsx(styles.hubCardTop, showCases && styles.hubCardTopSpaced)}>
            <div className={styles.hubWelcome}>
              <h2>Welcome, {participantName}!</h2>
              <div className={styles.badges}>
                <span className={styles.tierBadge}>
                  <TierIcon width={16} height={16} aria-hidden="true" />
                  {tier.name.toUpperCase()} Tier
                </span>
              </div>
            </div>
            <div className={styles.spinsCount}>
              <div data-testid="spins-count">
                {remaining}/{spinsTotal}
              </div>
              <p>Spins Available</p>
            </div>
          </div>
          {showCases && (
            <div className={styles.casesPanel}>
              <div className={styles.casesIcon}>
                <Package width={28} height={28} aria-hidden="true" />
              </div>
              <div>
                <p className={styles.casesLabel}>Cases Purchased</p>
                <p className={styles.casesValue}>{casesPurchased}</p>
              </div>
              <div className={styles.eligible}>
                <TrendingUp width={16} height={16} aria-hidden="true" />
                <span>Eligible</span>
              </div>
            </div>
          )}
        </div>
      </motion.div>

      {history.length > 0 && (
        <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className={styles.history}>
          <p id={`${popupTitleId}-history`}>Spin History</p>
          <ul aria-labelledby={`${popupTitleId}-history`}>
            {history.map((h, i) => (
              <HistoryItem key={i} entry={h} isLast={i === history.length - 1} />
            ))}
          </ul>
        </motion.div>
      )}

      <motion.div initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }} className={styles.hubTitle}>
        <h1>
          Spin to <span>Win!</span>
        </h1>
        <p>Try your luck and win amazing prizes</p>
        {closing && <p className={styles.closing}>Closes on {closing}</p>}
      </motion.div>

      <div className={styles.wheel} aria-hidden="true">
        <div className={styles.pointer}>
          <motion.div
            className={styles.pointerArrow}
            animate={isSpinning ? { scale: [1, 1.15, 1] } : {}}
            transition={{ duration: 0.3, repeat: isSpinning ? Infinity : 0 }}
          />
        </div>
        <motion.div
          className={styles.wheelGlow}
          style={{ boxShadow: glow(60, 0.5) }}
          animate={isSpinning ? { boxShadow: [glow(40, 0.4), glow(80, 0.8), glow(40, 0.4)] } : { boxShadow: glow(60, 0.5) }}
          transition={{ duration: 0.5, repeat: isSpinning ? Infinity : 0 }}
        />
        <motion.div
          className={styles.wheelDisc}
          animate={wheel}
          initial={{ rotate: IDLE_ROTATION }}
          data-testid="spin-wheel"
        >
          <svg viewBox="0 0 100 100">
            {WEDGES.map((w, i) => {
              const prize = w.result === 'win';
              return (
                <g key={i}>
                  <path
                    d={w.path}
                    strokeWidth="0.5"
                    style={{ fill: prize ? 'var(--tier-prize-fill)' : 'white', stroke: 'var(--tier-segment-stroke)' }}
                  />
                  <text
                    x={w.label.x}
                    y={w.label.y}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    fontSize="3.5"
                    fontWeight="bold"
                    transform={`rotate(${w.labelAngle}, ${w.label.x}, ${w.label.y})`}
                    style={{ fill: prize ? 'var(--tier-prize-text)' : 'var(--spin-primary)' }}
                  >
                    {prize ? '🎁 PRIZE' : 'TRY AGAIN'}
                  </text>
                </g>
              );
            })}
          </svg>
          <div className={styles.wheelCentre}>
            <motion.div
              className={styles.wheelHub}
              animate={isSpinning ? { scale: [1, 1.1, 1] } : {}}
              transition={{ duration: 0.3, repeat: isSpinning ? Infinity : 0 }}
            >
              <Sparkles width={32} height={32} />
            </motion.div>
          </div>
        </motion.div>
      </div>

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.3 }}
        className={styles.spinArea}
      >
        {terms && <div className={styles.hubTerms}>{termsTick.row}</div>}
        <button
          ref={buttonRef}
          type="button"
          onClick={spin}
          disabled={isSpinning}
          aria-disabled={mustAgree || undefined}
          className={clsx(styles.button, styles.spinButton, mustAgree && styles.buttonWaiting)}
        >
          {isSpinning ? (
            <motion.span
              animate={{ opacity: [1, 0.5, 1] }}
              transition={{ duration: 0.5, repeat: Infinity }}
            >
              Spinning...
            </motion.span>
          ) : (
            <>
              <Sparkles className={styles.iconBefore} aria-hidden="true" />
              SPIN NOW
            </>
          )}
        </button>
      </motion.div>
    </div>
  );
}

/**
 * The popup after a spin that leaves more spins. The wording is fixed word for word by the owner (decision S11):
 * after a win it must not hint at how the remaining spins will end.
 */
function ResultMessage({
  kind,
  spinsLeft,
  titleId,
  onClose,
}: {
  kind: 'lose' | 'won';
  spinsLeft: number;
  titleId: string;
  onClose: () => void;
}) {
  const won = kind === 'won';
  return (
    <div className={styles.popupBody}>
      <motion.div
        initial={{ scale: 0 }}
        animate={{ scale: 1 }}
        transition={{ delay: 0.1, type: 'spring' }}
        className={clsx(styles.popupIcon, won && styles.popupIconWon)}
      >
        {won ? <Crown width={48} height={48} aria-hidden="true" /> : <Frown width={48} height={48} aria-hidden="true" />}
      </motion.div>
      <h2 id={titleId} className={styles.popupTitle}>
        {won ? '🎉 Congratulations!' : 'Better Luck Next Time!'}
      </h2>
      {won ? (
        <>
          <p className={styles.popupWonLine}>You won a prize!</p>
          <p className={styles.popupClaimLine}>
            Complete your remaining <strong>{spinsLeft}</strong> spin{spinsLeft > 1 ? 's' : ''} to claim it.
          </p>
        </>
      ) : (
        <p className={styles.popupLoseLine}>
          You still have <strong>{spinsLeft}</strong> spin{spinsLeft > 1 ? 's' : ''} remaining.
        </p>
      )}
      <button
        type="button"
        data-autofocus
        onClick={onClose}
        className={clsx(styles.button, styles.buttonPrimary, styles.buttonLarge)}
      >
        {won ? 'Continue Spinning' : 'Try Again'}
      </button>
    </div>
  );
}

const HISTORY_TEXT: Record<SpinResult, string> = { win: '🎉 Won!', lose: 'Try Again' };

function HistoryItem({ entry, isLast }: { entry: SpinHistoryEntry; isLast: boolean }) {
  return (
    <motion.li
      initial={isLast ? { scale: 0, opacity: 0 } : false}
      animate={{ scale: 1, opacity: 1 }}
      className={clsx(styles.historyItem, entry.result === 'win' && styles.historyItemWon)}
    >
      <span>#{entry.spinNumber}</span>
      <span>{HISTORY_TEXT[entry.result]}</span>
    </motion.li>
  );
}
