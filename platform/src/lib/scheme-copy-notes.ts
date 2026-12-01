/**
 * Hand-off of a scheme copy's `notes` from the Copy action to the new draft's edit page.
 *
 * Primary store: module memory (survives the client-side router.push). Secondary:
 * sessionStorage, so the notes survive a reload of the edit page until the admin dismisses
 * them. Every storage access is guarded — a blocked/absent sessionStorage never breaks the flow.
 */
import type { SchemeCopyNote } from './schemes';

export interface StoredCopyNotes {
  sourceName?: string;
  notes: SchemeCopyNote[];
}

const memory = new Map<string, StoredCopyNotes>();
const storageKey = (schemeId: string) => `scheme-copy-notes:${schemeId}`;

export function saveCopyNotes(schemeId: string, value: StoredCopyNotes): void {
  memory.set(schemeId, value);
  try {
    sessionStorage.setItem(storageKey(schemeId), JSON.stringify(value));
  } catch {
    /* storage unavailable — the in-memory copy still carries the notes across navigation */
  }
}

export function readCopyNotes(schemeId: string): StoredCopyNotes | null {
  const hit = memory.get(schemeId);
  if (hit) return hit;
  try {
    const raw = sessionStorage.getItem(storageKey(schemeId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredCopyNotes;
    return Array.isArray(parsed?.notes) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearCopyNotes(schemeId: string): void {
  memory.delete(schemeId);
  try {
    sessionStorage.removeItem(storageKey(schemeId));
  } catch {
    /* ignore */
  }
}
