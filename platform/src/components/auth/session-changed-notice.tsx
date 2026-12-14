'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { logout } from '@/lib/auth-client';
import { loginUrlWithNext } from '@/lib/return-to';
import { SESSION_IDENTITY_CHANGED_EVENT } from '@/lib/page-identity';
import { useSessionUserChange } from '@/lib/session-user-change';
import { isSessionLeaving } from '@/lib/session-leaving';

/**
 * ⚠️ PLATFORM-WIDE (owner decision 2026-12-12). When this browser's sign-in changes under an open tab — another tab
 * signs out, signs in as someone else, or (Gifsy operator) switches client — or the API refuses a write from this page
 * because it belongs to a different sign-in (409 SESSION_IDENTITY_CHANGED, lib/page-identity), the portal shell AND
 * the page are REPLACED by this plain full-screen notice. No keep-alive: typed input is accepted as lost.
 *
 * Wrap each portal SHELL with <SessionChangeGate> INSIDE RequireAuth. The decision is made during render
 * (useSyncExternalStore / state set in the same event batch), so the shell never renders — and its effects
 * (redirects, access checks) never run — with the changed identity. Once shown, the notice stays (latched); if the same
 * user signs back in it switches to "Reload" — the old page is never silently remounted. The tab's OWN sign-out /
 * client switch never shows it.
 *
 * Rendered in its own portal on document.body, above everything (Radix modals included), with pointer-events on and
 * every pointer / click event stopped at the notice — so nothing behind it (an open dialog's "outside click") ever
 * sees a click. (The dialog itself is part of the replaced page, so it unmounts.)
 */

type NoticeKind = 'signed-out' | 'switched' | 'client-switched' | 'outlet-switched' | 'identity' | 'returned';

interface NoticeState {
  kind: NoticeKind;
  otherUserName: string | null;
  fromBrand: string | null;
  toBrand: string | null;
  fromOutlet: string | null;
}

const BUTTON = 'inline-flex items-center justify-center min-h-11 px-5 text-sm font-medium rounded-lg';
/**
 * The TOP of the stacking order (max 32-bit z-index). It must beat every app layer: Radix modals (z-50), the
 * reconnect banner (1000), the Bajaj notification reminder (2147483645) and the install prompt (2147483646) —
 * found on staging 2026-12-14: the reminder sat on top of the "You've been signed out" notice and greyed it out.
 */
export const NOTICE_Z_INDEX = 2147483647;

function loginHref(): string {
  return loginUrlWithNext(`${window.location.pathname}${window.location.search}`);
}

export function SessionChangeGate({ children, tone = 'light' }: { children: React.ReactNode; tone?: 'light' | 'dark' }) {
  const change = useSessionUserChange();
  const [identityRefused, setIdentityRefused] = useState(false);
  useEffect(() => {
    const on = () => setIdentityRefused(true);
    window.addEventListener(SESSION_IDENTITY_CHANGED_EVENT, on);
    return () => window.removeEventListener(SESSION_IDENTITY_CHANGED_EVENT, on);
  }, []);

  const currentKind: NoticeKind | null =
    change.status !== 'same' ? change.status : identityRefused ? 'identity' : null;

  // Latched during render (not in an effect) so the shell is never rendered for the changed identity.
  const [last, setLast] = useState<NoticeState | null>(null);
  const now: NoticeState | null = currentKind
    ? {
        kind: currentKind,
        otherUserName: change.otherUserName,
        fromBrand: change.fromBrand,
        toBrand: change.toBrand,
        fromOutlet: change.fromOutlet,
      }
    : null;
  if (now && (!last || last.kind !== now.kind || last.otherUserName !== now.otherUserName || last.toBrand !== now.toBrand)) {
    setLast(now);
  }
  if (!last && !now) return <>{children}</>;

  let shown: NoticeState;
  if (now) shown = now;
  else if (isSessionLeaving() || last!.kind === 'identity') {
    // This tab is signing out from the notice ("Sign out") — keep the last message until the browser navigates; and a
    // refused write (409) stays as it is: nothing about it "comes back".
    shown = last!;
  } else {
    // Whatever changed is back to how this page was (same user, original client / outlet): reload to continue.
    shown = { kind: 'returned', otherUserName: null, fromBrand: null, toBrand: null, fromOutlet: null };
  }
  return <SessionChangedNotice state={shown} tone={tone} />;
}

export function SessionChangedNotice({ state, tone = 'light' }: { state: NoticeState; tone?: 'light' | 'dark' }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  // Focus the heading when the notice appears and whenever its MESSAGE really changes — that is how it is announced
  // (no role="alert" on top, which would read it twice — the same pattern as RequireAuth's screens).
  const messageKey = `${state.kind}|${state.otherUserName ?? ''}|${state.toBrand ?? ''}|${state.fromOutlet ?? ''}`;
  useEffect(() => {
    headingRef.current?.focus();
  }, [messageKey]);

  // No pointer / click event may travel past the notice (e.g. to a dialog's document-level outside-click handler).
  // Stopped in React's own (bubble) dispatch at the notice root: the notice's buttons still get their clicks first, and
  // the native event then stops at the portal container — it never reaches `document`.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  const dark = tone === 'dark';
  const page = dark ? 'bg-gray-950 text-white' : 'bg-gray-50 text-gray-900';
  const card = dark ? 'bg-gray-900 border-white/10' : 'bg-white border-gray-200';
  const muted = dark ? 'text-white/70' : 'text-gray-600';
  const secondary = dark
    ? 'border border-white/30 text-white hover:bg-white/10'
    : 'border border-gray-300 text-gray-700 hover:bg-gray-50';
  const primary = 'bg-[var(--brand-primary)] text-white hover:opacity-90';
  const reloadButton = (label = 'Reload') => (
    <button type="button" className={`${BUTTON} ${primary}`} onClick={() => window.location.reload()}>
      {label}
    </button>
  );

  const signOut = async () => {
    setSigningOut(true);
    setSignOutFailed(false);
    const res = await logout({ redirectTo: loginHref(), requireServerSignOut: true });
    if (!res.ok) {
      // "Couldn't sign out" only for a real server failure; a cancelled confirm just stays on the notice.
      setSignOutFailed(res.reason === 'server');
      setSigningOut(false);
    }
  };

  let heading: string;
  let body: string;
  let actions: React.ReactNode;
  switch (state.kind) {
    case 'signed-out':
      heading = "You've been signed out";
      body = 'This browser was signed out, so this page was closed. Sign in to continue.';
      actions = (
        <button type="button" className={`${BUTTON} ${primary}`} onClick={() => window.location.assign(loginHref())}>
          Sign in
        </button>
      );
      break;
    case 'switched':
      heading = 'Someone else is signed in';
      body = `${state.otherUserName ?? 'Someone else'} signed in on this browser in another tab, so this page was closed.`;
      actions = (
        <>
          {reloadButton(state.otherUserName ? `Continue as ${state.otherUserName}` : 'Continue as them')}
          <button type="button" className={`${BUTTON} ${secondary}`} disabled={signingOut} onClick={() => void signOut()}>
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </>
      );
      break;
    case 'client-switched':
      heading = 'You switched client in another tab';
      body = `This page was showing ${state.fromBrand ?? 'the Gifsy platform'}. Reload to continue in ${state.toBrand ?? 'the Gifsy platform'}.`;
      actions = reloadButton();
      break;
    case 'outlet-switched':
      heading = 'You switched outlet in another tab';
      body = `This page was showing ${state.fromOutlet ?? 'another outlet'}. Reload to continue with the outlet you picked.`;
      actions = reloadButton();
      break;
    case 'identity':
      heading = 'This page belongs to a different sign-in';
      body = "This browser's sign-in changed, so your change was not saved. Reload to continue.";
      actions = reloadButton();
      break;
    default:
      heading = "You're signed in again";
      body = "You're signed in again — reload to continue.";
      actions = reloadButton();
  }

  const notice = (
    <div
      ref={rootRef}
      onPointerDown={stop}
      onPointerUp={stop}
      onMouseDown={stop}
      onMouseUp={stop}
      onClick={stop}
      onTouchStart={stop}
      onTouchEnd={stop}
      onFocus={stop}
      className={`fixed inset-0 overflow-y-auto flex items-center justify-center p-4 ${page}`}
      style={{ zIndex: NOTICE_Z_INDEX, pointerEvents: 'auto' }}
      data-testid="session-changed-notice"
    >
      <div data-testid="session-changed-card" className={`w-full max-w-md rounded-2xl border p-6 text-center ${card}`}>
        <h1 ref={headingRef} tabIndex={-1} className="text-lg font-semibold outline-none">
          {heading}
        </h1>
        <p className={`mt-2 text-sm ${muted}`}>{body}</p>
        {signOutFailed && (
          <p className={`mt-3 text-sm font-medium ${dark ? 'text-red-300' : 'text-red-700'}`} data-testid="session-signout-failed">
            Couldn&apos;t sign out. Please try again.
          </p>
        )}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">{actions}</div>
      </div>
    </div>
  );
  // Client-only (the gate lives inside RequireAuth, which never renders it on the server).
  return typeof document === 'undefined' ? null : createPortal(notice, document.body);
}
