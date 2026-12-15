'use client';

/**
 * Switch a Gifsy operator into a client ("assume" it) and open a page there with a FULL page load.
 *
 * The one code path behind every "work in this client" control: the "Work in brand" picker (BrandSwitcher), the
 * "Scratch-card setup" button on the Gifsy client page, and the scratch portal's client picker. The full page load
 * matters: the expected-identity latch (session-change watcher) and every layout re-read their state on a fresh
 * load, so a client-side router push must never be used here.
 *
 * Steps: session-change guards (something in flight in this tab may veto — e.g. a Sales Import upload) → assume →
 * `window.location.href = destination`. A stale server-action id after a deploy self-heals with a one-shot reload.
 * Any other failure (e.g. a GIFSY_STAFF without a grant for that client) is returned with the server's own message so
 * the caller can show it plainly.
 */

import { assumeTenant } from '@/lib/auth-client';
import { runSessionChangeGuards } from '@/lib/session-change-guards';
import { isStaleDeploymentError, recoverFromStaleDeployment } from '@/lib/stale-deploy';

export type SwitchIntoClientResult =
  | { status: 'navigating' }
  | { status: 'cancelled' }
  | { status: 'failed'; error: string };

export async function switchIntoClient(
  slug: string,
  destination: string,
  opts: { onStart?: () => void } = {},
): Promise<SwitchIntoClientResult> {
  if (!(await runSessionChangeGuards('switch-brand'))) return { status: 'cancelled' };
  opts.onStart?.();
  try {
    await assumeTenant(slug);
    window.location.href = destination;
    return { status: 'navigating' };
  } catch (e) {
    if (isStaleDeploymentError(e) && recoverFromStaleDeployment()) return { status: 'navigating' };
    return { status: 'failed', error: e instanceof Error && e.message ? e.message : 'Switch failed' };
  }
}

/** The current page's path + query (no #fragment, so assigning it is a real full page load). */
export function currentPathAndQuery(): string {
  return `${window.location.pathname}${window.location.search}`;
}
