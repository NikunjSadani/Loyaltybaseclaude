import type { SpinResult } from './types';

/** Eight wedges, starting at the top and going clockwise. Two results only: the gift is chosen later. */
export const SEGMENTS: readonly SpinResult[] = ['win', 'lose', 'win', 'lose', 'win', 'lose', 'win', 'lose'];

export const SEGMENT_ANGLE = 360 / SEGMENTS.length;

/** Half a wedge, so the pointer rests in the middle of a "Try Again" wedge and not on the line between two. */
export const IDLE_ROTATION = SEGMENT_ANGLE / 2;

const FULL_TURNS = 5;

/** The wedge under the pointer when the wheel is turned by `rotation` degrees. */
export function segmentAtPointer(rotation: number): SpinResult {
  const fromTop = (((360 - rotation) % 360) + 360) % 360;
  return SEGMENTS[Math.floor(fromTop / SEGMENT_ANGLE) % SEGMENTS.length];
}

/** Where the wheel must stop: five full turns, then the middle of a wedge that matches `result`. */
export function targetRotation(current: number, result: SpinResult, random: () => number = Math.random): number {
  const matching = SEGMENTS.flatMap((s, i) => (s === result ? [i] : []));
  const index = matching[Math.floor(random() * matching.length)];
  const wanted = (360 - (index * SEGMENT_ANGLE + SEGMENT_ANGLE / 2)) % 360;
  const now = ((current % 360) + 360) % 360;
  return current + 360 * FULL_TURNS + ((wanted - now + 360) % 360);
}

// Rounded so the server and every browser write the same number (their sine / cosine differ in the last digits).
const round = (n: number) => Math.round(n * 1000) / 1000;

function pointAt(angle: number, radius: number) {
  const rad = (angle - 90) * (Math.PI / 180);
  return { x: round(50 + radius * Math.cos(rad)), y: round(50 + radius * Math.sin(rad)) };
}

export const WEDGES = SEGMENTS.map((result, index) => {
  const angle = index * SEGMENT_ANGLE;
  const from = pointAt(angle, 50);
  const to = pointAt(angle + SEGMENT_ANGLE, 50);
  return {
    result,
    path: `M 50 50 L ${from.x} ${from.y} A 50 50 0 0 1 ${to.x} ${to.y} Z`,
    label: pointAt(angle + SEGMENT_ANGLE / 2, 32),
    labelAngle: angle + SEGMENT_ANGLE / 2,
  };
});
