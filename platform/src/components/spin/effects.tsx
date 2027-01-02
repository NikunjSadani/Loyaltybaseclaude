'use client';

import { useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';
import { Sparkles } from 'lucide-react';
import { useSpin } from './SpinRoot';
import styles from './spin.module.css';

/**
 * Repeatable "random" numbers (mulberry32). Real randomness while rendering would make the server's page and the
 * browser's page differ, and would move every sparkle each time the screen updates.
 */
function seededRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CONFETTI_COLORS = ['#592659', '#FFD700', '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#F7DC6F', '#BB8FCE'];

function makeConfetti(count: number, maxDelay: number, sizeRange: number) {
  const random = seededRandom(count);
  return Array.from({ length: count }, () => ({
    left: `${random() * 100}%`,
    rotate: random() * 720 - 360,
    duration: random() * 2 + 2,
    delay: random() * maxDelay,
    width: random() * sizeRange + 6,
    height: random() * sizeRange + 6,
    color: CONFETTI_COLORS[Math.floor(random() * CONFETTI_COLORS.length)],
  }));
}

/** Falling paper. */
export function Confetti({ count, maxDelay = 0.5, sizeRange = 12 }: { count: number; maxDelay?: number; sizeRange?: number }) {
  const [pieces] = useState(() => makeConfetti(count, maxDelay, sizeRange));
  const [fall] = useState(() => (typeof window === 'undefined' ? 1000 : window.innerHeight + 100));
  const { layer } = useSpin();
  const confetti = (
    <div className={styles.confetti} aria-hidden="true" data-testid="spin-confetti">
      {pieces.map((p, i) => (
        <motion.div
          key={i}
          className={styles.confettiPiece}
          style={{ left: p.left }}
          initial={{ y: 0, rotate: 0, opacity: 1 }}
          animate={{ y: fall, rotate: p.rotate, opacity: 0 }}
          transition={{ duration: p.duration, delay: p.delay, ease: 'easeOut' }}
        >
          <div style={{ width: p.width, height: p.height, backgroundColor: p.color, borderRadius: 8 }} />
        </motion.div>
      ))}
    </div>
  );
  return layer ? createPortal(confetti, layer) : confetti;
}

/** Small stars that drift up and down behind a screen. */
export function FloatingSparkles({
  count,
  color,
  size,
  rise,
  opacity,
  scale = 1,
}: {
  count: number;
  color: string;
  size: number;
  rise: number;
  opacity: [number, number];
  scale?: number;
}) {
  const [stars] = useState(() => {
    const random = seededRandom(count * 31 + size);
    return Array.from({ length: count }, () => ({
      left: `${random() * 100}%`,
      top: `${random() * 100}%`,
      duration: 2 + random() * 2,
      delay: random() * 2,
    }));
  });
  return (
    <>
      {stars.map((s, i) => (
        <motion.div
          key={i}
          className={styles.sparkle}
          style={{ left: s.left, top: s.top, color }}
          animate={{ y: [0, -rise, 0], opacity: [opacity[0], opacity[1], opacity[0]], scale: [1, scale, 1] }}
          transition={{ duration: s.duration, repeat: Infinity, delay: s.delay }}
        >
          <Sparkles width={size} height={size} />
        </motion.div>
      ))}
    </>
  );
}

/** A large blurred light that slowly grows and shrinks. */
export function GlowBlob({
  className,
  color,
  scale,
  opacity,
  seconds,
}: {
  className: string;
  color: string;
  scale: [number, number, number];
  opacity?: [number, number, number];
  seconds: number;
}) {
  return (
    <motion.div
      className={`${styles.blob} ${className}`}
      style={{ backgroundColor: color }}
      animate={opacity ? { scale, opacity } : { scale }}
      transition={{ duration: seconds, repeat: Infinity }}
    />
  );
}
