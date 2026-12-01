/**
 * Hand-off of a scheme copy's `notes` from the Copy action to the new draft's edit page.
 *
 * Primary store: module memory (survives the client-side router.push). Secondary:
 * sessionStorage, so the notes survive a reload of the edit page until the admin dismisses
 * them. Both are keyed by the SESSION SCOPE (host | user id | assumed brand — the same scope the
 * session cache uses; the FE deliberately has no clientId) + the new scheme id, so a different
 * login or a tenant switch in this tab never sees another session's notes. The page also shows
 * them only after the scheme itself loaded (a 404 / other-tenant scheme never shows a banner).
 * Every storage access is guarded — a blocked/absent sessionStorage never breaks the flow.
 */
import type { SchemeCopyNote } from './schemes';
import { sessionScope } from './session-cache';

export interface StoredCopyNotes {
  /** The original scheme's name, when the Copy action knew it. */
  sourceName?: string;
  /** The copy's REAL name as the server created it (incl. any " (2)"). */
  newName?: string;
  notes: SchemeCopyNote[];
}

const memory = new Map<string, StoredCopyNotes>();
const keyFor = (schemeId: string) => `scheme-copy-notes:${sessionScope()}:${schemeId}`;

export function saveCopyNotes(schemeId: string, value: StoredCopyNotes): void {
  const key = keyFor(schemeId);
  memory.set(key, value);
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable — the in-memory copy still carries the notes across navigation */
  }
}

export function readCopyNotes(schemeId: string): StoredCopyNotes | null {
  const key = keyFor(schemeId);
  const hit = memory.get(key);
  if (hit) return hit;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredCopyNotes;
    return Array.isArray(parsed?.notes) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearCopyNotes(schemeId: string): void {
  const key = keyFor(schemeId);
  memory.delete(key);
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}
