/**
 * Can this browser keep the signed-in user? The portals read the NON-sensitive stored `user` (localStorage) for
 * routing and identity, so a browser that blocks site data — or whose storage for this site is full — cannot stay
 * signed in. Used by the login page (before sending an OTP, and when saving the user) and by RequireAuth.
 */

export type StorageProblem = 'blocked' | 'full';

/** Classify a storage exception: QuotaExceededError (any browser spelling) → 'full'; anything else → 'blocked'. */
export function storageProblemOf(err: unknown): StorageProblem {
  const name = (err as { name?: string } | null)?.name ?? '';
  const code = (err as { code?: number } | null)?.code;
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22 || code === 1014) return 'full';
  return 'blocked';
}

/** null when localStorage can be read AND written; otherwise what is wrong. */
export function probeStorage(): StorageProblem | null {
  try {
    const key = '__storage_probe__';
    window.localStorage.setItem(key, '1');
    window.localStorage.removeItem(key);
    return null;
  } catch (err) {
    return storageProblemOf(err);
  }
}

export const STORAGE_MESSAGES: Record<StorageProblem, string> = {
  blocked:
    "This browser isn't letting the site save your sign-in. If you opened this from WhatsApp or another app, open it in Chrome or Safari instead. Otherwise allow site data for this site.",
  full: "This browser's storage for this site is full. Clear this site's data, then try again.",
};
