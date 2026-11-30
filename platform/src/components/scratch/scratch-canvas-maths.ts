/** Scratch-off maths (design §7.2): sample the overlay's alpha every 8 px; ≥ 30 % cleared ⇒ reveal. */
export const SCRATCH_REVEAL_THRESHOLD = 0.3;
export const SCRATCH_SAMPLE_STEP = 8;

/** Share of sampled pixels whose alpha is 0 (scratched away). `data` = RGBA from getImageData. */
export function scratchedFraction(data: Uint8ClampedArray, width: number, height: number, step = SCRATCH_SAMPLE_STEP): number {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) return 0;
  let total = 0;
  let clear = 0;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      total++;
      if (data[(y * width + x) * 4 + 3] === 0) clear++;
    }
  }
  return total === 0 ? 0 : clear / total;
}
