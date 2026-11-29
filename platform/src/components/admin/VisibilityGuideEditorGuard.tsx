'use client';

/**
 * Unsaved-changes guard for the Visibility GUIDE editor — kept in its own light module so the pages can import
 * `confirmLeaveGuide` without pulling in the editor.
 */

import { useUnsavedChangesGuard } from '@/lib/use-unsaved-changes-guard';

/** The one question asked before leaving the guide with unsaved edits (tab switch / in-app link / tab close). */
export const GUIDE_UNSAVED_MESSAGE = 'You have unsaved guide changes — leave without saving?';

/** True when leaving is OK: nothing unsaved, or the person confirmed. */
export function confirmLeaveGuide(dirty: boolean): boolean {
  if (!dirty) return true;
  try {
    return window.confirm(GUIDE_UNSAVED_MESSAGE);
  } catch {
    return true;
  }
}

/**
 * While `dirty`: the platform's shared unsaved-changes guard (`useUnsavedChangesGuard`) with the guide's question —
 * browser tab close / reload, in-app link clicks AND browser / Android Back (U-F3). Tab switches inside a page are
 * guarded by the page via `confirmLeaveGuide`.
 */
export function useUnsavedGuideGuard(dirty: boolean) {
  useUnsavedChangesGuard(dirty, GUIDE_UNSAVED_MESSAGE);
}
