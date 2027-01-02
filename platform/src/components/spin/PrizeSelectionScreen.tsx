'use client';

/** The gift page: swipe through the tier's gifts, pick one, claim it. */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import clsx from 'clsx';
import { motion } from 'framer-motion';
import {
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Crown,
  PackageX,
  PartyPopper,
  RefreshCw,
  Trophy,
} from 'lucide-react';
import { Confetti, FloatingSparkles, GlowBlob } from './effects';
import { SpinLogo, useSpin } from './SpinRoot';
import { tierVariables } from './theme';
import { errorKind, errorText, type SpinGift, type SpinTierLook } from './types';
import styles from './spin.module.css';

export interface PrizeSelectionScreenProps {
  tier: SpinTierLook;
  /** Empty shows "Couldn't load prizes" with a Retry button. */
  gifts: SpinGift[];
  /** The gift chosen earlier: marked from the start. Read once. */
  initialGiftId?: string | null;
  /** Loads the gifts again, passes them down as `gifts`, and resolves to them. */
  onRetryLoad: () => Promise<SpinGift[]>;
  /** Saves the choice and shows the claim form. */
  onClaim: (giftId: string) => Promise<void>;
}

const isImageAddress = (value: string) => /^(https?:|blob:|data:image\/|\/)/i.test(value);

export function PrizeSelectionScreen({ tier, gifts, initialGiftId = null, onRetryLoad, onClaim }: PrizeSelectionScreenProps) {
  const { palette } = tier;
  const { brand, notify } = useSpin();
  const [showConfetti, setShowConfetti] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(initialGiftId);
  const [isClaiming, setIsClaiming] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [startIndex] = useState(() => Math.max(0, gifts.findIndex((g) => g.id === initialGiftId)));
  const [currentIndex, setCurrentIndex] = useState(startIndex);
  const [brokenPictures, setBrokenPictures] = useState<string[]>([]);
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; scrollLeft: number } | null>(null);
  const busy = useRef(false);

  // Looked up each time, so a gift that has gone from the list can never still be claimed.
  const selected = gifts.find((g) => g.id === selectedId) ?? null;

  useEffect(() => {
    const timer = setTimeout(() => setShowConfetti(false), 5000);
    return () => clearTimeout(timer);
  }, []);

  /** How far the track is scrolled when card `index` is in the middle. */
  const scrollLeftOf = (index: number) => {
    const box = track.current;
    const card = box?.children[index] as HTMLElement | undefined;
    const first = box?.children[0] as HTMLElement | undefined;
    return card && first ? card.offsetLeft - first.offsetLeft : 0;
  };

  // The marked gift is in view from the start.
  useLayoutEffect(() => {
    const box = track.current;
    const card = box?.children[startIndex] as HTMLElement | undefined;
    if (startIndex > 0 && box && card) box.scrollTo?.({ left: card.offsetLeft - (box.children[0] as HTMLElement).offsetLeft });
  }, [startIndex]);

  const scrollToIndex = (index: number) => {
    track.current?.scrollTo({ left: scrollLeftOf(index), behavior: 'smooth' });
    setCurrentIndex(index);
  };

  const onScroll = () => {
    const at = track.current?.scrollLeft ?? 0;
    let nearest = 0;
    gifts.forEach((_, i) => {
      if (Math.abs(scrollLeftOf(i) - at) < Math.abs(scrollLeftOf(nearest) - at)) nearest = i;
    });
    setCurrentIndex(nearest);
  };

  const onMouseDown = (e: MouseEvent) => {
    drag.current = { x: e.pageX, scrollLeft: track.current?.scrollLeft ?? 0 };
  };
  const onMouseMove = (e: MouseEvent) => {
    if (!drag.current || !track.current) return;
    e.preventDefault();
    track.current.scrollLeft = drag.current.scrollLeft - (e.pageX - drag.current.x) * 1.5;
  };
  const endDrag = () => {
    drag.current = null;
  };

  const onCardKeyDown = (e: KeyboardEvent, id: string) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    setSelectedId(id);
  };

  const retry = async () => {
    if (busy.current) return;
    busy.current = true;
    setIsRetrying(true);
    try {
      const loaded = await onRetryLoad();
      if (loaded.length === 0) {
        notify({
          title: 'Still no prizes',
          description: 'No prizes are available right now. Please try again shortly.',
          problem: true,
        });
      }
    } catch (err) {
      if (errorKind(err) === 'page-shown') return;
      notify({
        title: "Couldn't load prizes",
        description: errorText(err, 'Please try again in a moment.'),
        problem: true,
      });
    } finally {
      busy.current = false;
      setIsRetrying(false);
    }
  };

  const claim = async () => {
    if (!selected || busy.current) return;
    busy.current = true;
    setIsClaiming(true);
    try {
      await onClaim(selected.id);
    } catch (err) {
      if (errorKind(err) === 'page-shown') return;
      notify({
        title: "Couldn't claim prize",
        description: errorText(err, 'Failed to claim this prize. Please try again.'),
        problem: true,
      });
    } finally {
      busy.current = false;
      setIsClaiming(false);
    }
  };

  const HeadIcon = palette.icon === 'crown' ? Crown : Trophy;

  return (
    <div className={clsx(styles.screen, styles.giftScreen)} style={tierVariables(palette)}>
      {showConfetti && <Confetti count={100} maxDelay={0.8} sizeRange={14} />}

      <div className={styles.fixedBackdrop} aria-hidden="true">
        <GlowBlob className={styles.giftBlob} color={palette.giftGlow} scale={[1, 1.2, 1]} opacity={[0.3, 0.5, 0.3]} seconds={3} />
        <FloatingSparkles count={15} color={palette.giftSparkle} size={20} rise={20} opacity={[0.4, 1]} scale={1.3} />
      </div>

      <SpinLogo />

      <motion.div
        initial={{ scale: 0, rotate: -180 }}
        animate={{ scale: 1, rotate: 0 }}
        transition={{ type: 'spring', stiffness: 100, delay: 0.2 }}
        className={clsx(styles.giftHeader, brand.logoUrl && styles.giftHeaderBelowLogo)}
      >
        <div className={styles.giftCongrats}>
          <PartyPopper width={32} height={32} aria-hidden="true" />
          <span>CONGRATULATIONS!</span>
          <PartyPopper width={32} height={32} aria-hidden="true" />
        </div>
        <motion.div
          animate={{ y: [0, -8, 0] }}
          transition={{ duration: 2, repeat: Infinity }}
          className={styles.giftHeadIcon}
        >
          <HeadIcon width={40} height={40} aria-hidden="true" />
        </motion.div>
        <h1>You Won !</h1>
        <p>Swipe to browse &amp; select your prize</p>
      </motion.div>

      <motion.div
        initial={{ opacity: 0, y: 30 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.5 }}
        className={styles.giftArea}
      >
        {gifts.length === 0 ? (
          <div className={styles.giftEmpty}>
            <div>
              <div className={styles.popupIconSmall}>
                <PackageX width={40} height={40} aria-hidden="true" />
              </div>
              <h2>Couldn&apos;t load prizes</h2>
              <p>We couldn&apos;t load your prizes right now — please retry.</p>
              <button
                type="button"
                onClick={retry}
                disabled={isRetrying}
                className={clsx(styles.button, styles.buttonPrimary, styles.popupPlainButton)}
              >
                <RefreshCw className={clsx(styles.iconBefore, isRetrying && styles.turning)} aria-hidden="true" />
                {isRetrying ? 'Retrying...' : 'Retry'}
              </button>
            </div>
          </div>
        ) : (
          <>
            {gifts.length > 1 && (
              <>
                <button
                  type="button"
                  aria-label="Previous prize"
                  disabled={currentIndex === 0}
                  onClick={() => scrollToIndex(Math.max(0, currentIndex - 1))}
                  className={clsx(styles.arrow, styles.arrowLeft)}
                >
                  <ChevronLeft width={24} height={24} />
                </button>
                <button
                  type="button"
                  aria-label="Next prize"
                  disabled={currentIndex >= gifts.length - 1}
                  onClick={() => scrollToIndex(Math.min(gifts.length - 1, currentIndex + 1))}
                  className={clsx(styles.arrow, styles.arrowRight)}
                >
                  <ChevronRight width={24} height={24} />
                </button>
              </>
            )}

            <div
              ref={track}
              onScroll={onScroll}
              onMouseDown={onMouseDown}
              onMouseMove={onMouseMove}
              onMouseUp={endDrag}
              onMouseLeave={endDrag}
              className={styles.track}
            >
              {gifts.map((gift, index) => {
                const isSelected = gift.id === selected?.id;
                const wanted = gift.imageUrl?.trim() || '🎁';
                const picture = brokenPictures.includes(wanted) ? '🎁' : wanted;
                return (
                  <motion.div
                    key={gift.id}
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ delay: 0.6 + index * 0.1 }}
                    className={styles.giftSlide}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      aria-pressed={isSelected}
                      aria-label={`Select prize ${gift.name}`}
                      onClick={() => setSelectedId(gift.id)}
                      onKeyDown={(e) => onCardKeyDown(e, gift.id)}
                      className={clsx(styles.giftCard, isSelected && styles.giftCardSelected)}
                    >
                      <div className={styles.giftCardBody}>
                        {isSelected && (
                          <motion.div initial={{ scale: 0 }} animate={{ scale: 1 }} className={styles.giftTick}>
                            <Check width={20} height={20} aria-hidden="true" />
                          </motion.div>
                        )}
                        {isImageAddress(picture) ? (
                          // eslint-disable-next-line @next/next/no-img-element -- address is set per campaign, any host
                          <img
                            src={picture}
                            alt=""
                            draggable={false}
                            onError={() => setBrokenPictures((prev) => [...prev, picture])}
                            className={styles.giftImage}
                          />
                        ) : (
                          <div className={styles.giftEmoji}>{picture}</div>
                        )}
                        <p className={styles.giftName}>{gift.name}</p>
                      </div>
                    </div>
                  </motion.div>
                );
              })}
            </div>

            {gifts.length > 1 && (
              <div className={styles.dots}>
                {gifts.map((gift, index) => (
                  <button
                    key={gift.id}
                    type="button"
                    aria-label={`Go to prize ${index + 1}`}
                    aria-current={index === currentIndex}
                    onClick={() => scrollToIndex(index)}
                    className={clsx(styles.dot, index === currentIndex && styles.dotCurrent)}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </motion.div>

      {gifts.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 1 }}
          className={styles.claimBar}
        >
          <button
            type="button"
            onClick={claim}
            disabled={!selected || isClaiming}
            className={clsx(styles.button, styles.claimButton)}
          >
            {isClaiming ? 'Claiming...' : 'Claim Your Prize'}
            {!isClaiming && <ArrowRight className={styles.iconAfter} aria-hidden="true" />}
          </button>
        </motion.div>
      )}
    </div>
  );
}
