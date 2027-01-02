/**
 * The request key of a spin whose result is not known yet, one per outlet entry.
 *
 * It is kept until the RESULT arrives, whatever goes wrong before that: a repeated key gets the saved result back, and a
 * key the server never saw simply makes the spin. So a lost reply, a refresh or a closed tab can neither cost nor add a
 * spin. It is in localStorage so that two tabs tapping together share one spin. Only the key and the number of spins used
 * before it are stored, nothing personal.
 */
const SAVED = /^([A-Za-z0-9_-]{16,64}) (\d+)$/;

interface Pending {
  key: string;
  usedBefore: number;
}
const nameOf = (entryId: string) => `spin-pending:${entryId}`;
/** Only for browsers that block storage: there a refresh forgets the key, but retries on the same page still share it. */
const memory = new Map<string, string>();

function read(entryId: string): Pending | null {
  let saved: string | null;
  try {
    saved = window.localStorage.getItem(nameOf(entryId)) ?? memory.get(entryId) ?? null;
  } catch {
    saved = memory.get(entryId) ?? null;
  }
  const m = SAVED.exec(saved ?? '');
  return m && { key: m[1], usedBefore: Number(m[2]) };
}

/** The key to send: the unfinished spin's own key, or `freshKey`, which is saved before it is used. */
export function pendingSpinKey(entryId: string, freshKey: string, spinsUsed: number): string {
  const pending = read(entryId) ?? { key: freshKey, usedBefore: spinsUsed };
  const text = `${pending.key} ${pending.usedBefore}`;
  try {
    window.localStorage.setItem(nameOf(entryId), text);
    memory.delete(entryId);
  } catch {
    memory.set(entryId, text);
  }
  return pending.key;
}

/** Call only when the spin's result has arrived. A newer key of another tab is left alone. */
export function spinResultArrived(entryId: string, key: string): void {
  if (read(entryId)?.key !== key) return;
  memory.delete(entryId);
  try {
    window.localStorage.removeItem(nameOf(entryId));
  } catch {
    /* storage blocked */
  }
}

/**
 * The server's own list of results is about to be shown. If a spin was counted since the unfinished one was sent, its
 * result is in that list, so there is nothing left to ask for. Otherwise the key stays: the spin may still be on its way.
 */
export function settlePendingSpin(entryId: string, spinsUsed: number): void {
  const pending = read(entryId);
  if (pending && spinsUsed > pending.usedBefore) spinResultArrived(entryId, pending.key);
}
