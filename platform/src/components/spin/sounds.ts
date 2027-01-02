import type { SpinResult } from './types';

export const SPIN_SOUNDS: Record<SpinResult, string> = {
  win: '/spin/winner.mp3',
  lose: '/spin/tryagain.mp3',
};

/** Plays the result sound. A phone that blocks or cannot load sound must never interrupt the spin. */
export function playSpinSound(result: SpinResult): void {
  try {
    void new Audio(SPIN_SOUNDS[result]).play()?.catch(() => undefined);
  } catch {
    // No audio support: the wheel and the popups carry the result.
  }
}
