/**
 * "This tab is signing itself out." Set by logout() and SessionExpiryGuard.onDead JUST BEFORE they remove the stored
 * user and navigate away, so the session-change watcher (lib/session-user-change) does not mistake the tab's OWN
 * sign-out for "another tab signed out" and flash the notice. Cleared only when the page comes back from the
 * back-forward cache (clearSessionLeaving); otherwise the tab is leaving (a full navigation resets this module).
 */

let leaving = false;

export function markSessionLeaving(): void {
  leaving = true;
}

export function isSessionLeaving(): boolean {
  return leaving;
}

/** A page restored from the back-forward cache never really left: its stale mark is cleared (pageshow persisted). */
export function clearSessionLeaving(): void {
  leaving = false;
}

/** Test-only. */
export function __resetSessionLeavingForTests(): void {
  leaving = false;
}
