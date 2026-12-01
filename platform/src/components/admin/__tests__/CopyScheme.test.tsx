/**
 * CopyScheme — the "Copy scheme" action, confirm dialog and the new-draft notes banner.
 *
 * CS1 visibility: shown only to users who may create schemes.
 * CS2 confirm dialog (shared Radix Modal): exact copied / not-copied lists, image line only when
 *     the scheme has an image; Cancel closes; Esc closes from ANY focused element; Tab stays inside.
 * CS3 confirm → POST → notes stashed → navigate → banner (real new name, every note grouped,
 *     NEEDS_FIX first) → dismiss clears.
 * CS4 double-click fires ONE request; disabled + "Copying…" in flight; Esc ignored in flight.
 * CS5 a definite refusal (4xx) → error + "Try again".
 * CS7 NO definite answer (504 / 5xx / network drop / empty 2xx) → "may have been made" + "Go to
 *     scheme list", never a blind retry, never stuck on "Copying…".
 * CS8 notes are scoped to the session (another login never sees them) and only shown once the
 *     scheme has loaded.
 * CS6/CS9 wiring: list cards; detail header passes the loaded name + image; 404 → no banner.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode; [k: string]: unknown }) =>
    React.createElement('a', { href, ...rest }, children),
}));

let PERMS: { role: string | null; ready: boolean; granted: string[] } = { role: 'GIFSY_ADMIN', ready: true, granted: [] };
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({
    role: PERMS.role,
    ready: PERMS.ready,
    permissions: PERMS.granted,
    error: false,
    retry: () => {},
    has: (p: string) => (PERMS.role === 'GIFSY_STAFF' ? PERMS.granted.includes(p) : true),
  }),
}));

const copyMock = vi.fn();
vi.mock('@/lib/schemes', () => ({ schemeApi: { copy: (...a: unknown[]) => copyMock(...a) } }));

import { CopySchemeButton, SchemeCopyNotesBanner } from '../CopyScheme';
import { clearCopyNotes, saveCopyNotes } from '@/lib/scheme-copy-notes';

const NOTES = [
  { kind: 'NOT_COPIED', message: 'Outlet roster not copied — upload the outlet list before activating; until then no outlet can enroll.' },
  { kind: 'ADJUSTED', message: 'Dates changed: the original ran A → B, which has already ended.' },
  { kind: 'NEEDS_FIX', message: 'The enrollment form was copied as it is, but it has 1 problem…' },
  { kind: 'NEEDS_FIX', message: 'Field 1 ("Kind"): Dropdown must have at least one option.' },
  { kind: 'INFO', message: 'The scheme image is shared with the original (the same picture), not duplicated.' },
];

function okResponse(id = 'new-1', name = 'Copy of Diwali Audit (2)') {
  return { success: true, data: { scheme: { id, name, status: 'DRAFT' }, sourceSchemeId: 'src-1', notes: NOTES } };
}

function setUser(id: string) {
  localStorage.setItem('user', JSON.stringify({ id, name: 'Op', role: 'GIFSY_ADMIN', phone: '' }));
}

beforeEach(() => {
  PERMS = { role: 'GIFSY_ADMIN', ready: true, granted: [] };
  pushMock.mockReset();
  copyMock.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  setUser('op-1');
  clearCopyNotes('new-1');
});

const trigger = () => screen.queryByRole('button', { name: /copy scheme/i });
const openDialog = (props: Partial<React.ComponentProps<typeof CopySchemeButton>> = {}) => {
  render(<CopySchemeButton schemeId="src-1" schemeName="Diwali Audit" {...props} />);
  fireEvent.click(trigger()!);
  return screen.getByRole('dialog', { name: 'Copy scheme' });
};

describe('CS1 — visibility follows the create permission', () => {
  it.each([
    ['GIFSY_ADMIN', true, [], true],
    ['GIFSY_STAFF', true, ['schemes:write'], true],
    ['GIFSY_STAFF', true, ['schemes:read'], false],
    ['GIFSY_STAFF', false, ['schemes:write'], false],
    ['CLIENT_ADMIN', true, [], false],
    ['MIS_USER', true, [], false],
    [null, true, [], false],
  ])('role=%s ready=%s perms=%j → visible=%s', (role, ready, granted, visible) => {
    PERMS = { role: role as string | null, ready: ready as boolean, granted: granted as string[] };
    render(<CopySchemeButton schemeId="src-1" schemeName="Diwali Audit" />);
    expect(!!trigger()).toBe(visible);
  });

  it('has an accessible name naming the scheme (icon variant has no visible text)', () => {
    render(<CopySchemeButton schemeId="src-1" schemeName="Diwali Audit" variant="icon" />);
    expect(screen.getByRole('button', { name: 'Copy scheme Diwali Audit' })).toBeInTheDocument();
  });
});

describe('CS2 — confirm dialog', () => {
  it('says exactly what is and is not copied; no image line without an image', () => {
    const dialog = openDialog();
    expect(dialog).toHaveTextContent('“Copy of Diwali Audit”');
    expect(dialog).toHaveTextContent('“Copy of Diwali Audit (2)”');
    expect(dialog).toHaveTextContent(/draft/i);
    expect(dialog).toHaveTextContent('The enrollment form');
    expect(dialog).toHaveTextContent('The audience rules');
    expect(dialog).toHaveTextContent('The WhatsApp confirmation setup');
    expect(dialog).toHaveTextContent('Any other scheme settings stored with it');
    expect(dialog).not.toHaveTextContent('The scheme image');
    expect(dialog).toHaveTextContent('The outlet roster');
    expect(dialog).toHaveTextContent('Enrollments, submissions, photos and files');
    expect(dialog).toHaveTextContent('Broadcasts, report data and form version history');
  });

  it('lists the shared image when the scheme has one', () => {
    expect(openDialog({ imageUrl: 'https://cdn/x.png' })).toHaveTextContent('The scheme image (shared, not duplicated)');
  });

  it('Cancel closes without a request', () => {
    openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(copyMock).not.toHaveBeenCalled();
  });

  it('Esc closes wherever focus is inside the dialog', async () => {
    const user = userEvent.setup();
    openDialog();
    screen.getByRole('button', { name: 'Copy as draft' }).focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('traps focus: Tab from the last control wraps back inside the dialog', async () => {
    const user = userEvent.setup();
    const dialog = openDialog();
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });
});

describe('CS3 — confirm → navigate → notes', () => {
  it('copies, navigates to the new draft, and the banner shows the REAL new name and every note (NEEDS_FIX first)', async () => {
    copyMock.mockResolvedValue(okResponse());
    openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Copy as draft' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/schemes/new-1'));
    expect(copyMock).toHaveBeenCalledWith('src-1');

    render(<SchemeCopyNotesBanner schemeId="new-1" loaded />);
    const banner = await screen.findByRole('region', { name: /“Copy of Diwali Audit \(2\)” was created as a draft copy of “Diwali Audit”/ });
    const text = banner.textContent ?? '';
    for (const n of NOTES) expect(text).toContain(n.message);
    const order = ['Must be fixed before activating', 'Changed in the copy', 'Not copied', 'Good to know'].map((h) => text.indexOf(h));
    expect(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss copy notes' }));
    expect(screen.queryByRole('region', { name: /copy of/i })).not.toBeInTheDocument();
    // Dismiss cleared the stored notes too.
    render(<SchemeCopyNotesBanner schemeId="new-1" loaded />);
    expect(screen.queryByRole('region', { name: /copy of/i })).not.toBeInTheDocument();
  });
});

describe('CS4 — loading + double-click', () => {
  it('fires ONE request on a double-click; disabled while copying; Esc ignored in flight', async () => {
    let resolve!: (v: unknown) => void;
    copyMock.mockReturnValue(new Promise((r) => { resolve = r; }));
    openDialog();
    const confirmBtn = screen.getByRole('button', { name: 'Copy as draft' });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(copyMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /copying/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => { resolve(okResponse()); });
    await waitFor(() => expect(pushMock).toHaveBeenCalledTimes(1));
  });
});

describe('CS5 — a definite refusal (4xx)', () => {
  it('shows the error, keeps the dialog open, and retry works', async () => {
    copyMock.mockResolvedValueOnce({ success: false, error: 'Scheme not found', status: 404 });
    openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Copy as draft' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Copy failed: Scheme not found');
    expect(pushMock).not.toHaveBeenCalled();

    copyMock.mockResolvedValueOnce(okResponse());
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/schemes/new-1'));
    expect(copyMock).toHaveBeenCalledTimes(2);
  });
});

describe('CS7 — no definite answer: the copy MAY exist', () => {
  it.each([
    ['a gateway timeout (504)', { success: false, error: 'Gateway Timeout', status: 504 }, /didn’t reply in time/],
    ['a server error (500)', { success: false, error: 'Internal Server Error', status: 500 }, /may have been made/],
    ['a dropped connection (no status)', { success: false, error: 'Failed to fetch' }, /could not be reached/],
    ['an empty 2xx body', { success: true, data: undefined }, /reply was empty/],
    ['a 2xx without a scheme id', { success: true, data: { notes: [] } }, /reply was empty/],
  ])('%s → "may have been made" + Go to scheme list, no retry, not stuck', async (_label, response, reason) => {
    copyMock.mockResolvedValueOnce(response);
    openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Copy as draft' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/We didn.t get an answer/);
    expect(alert).toHaveTextContent(reason);
    expect(alert).toHaveTextContent('Check the scheme list for “Copy of Diwali Audit” before trying again.');
    expect(screen.queryByRole('button', { name: /try again|copy as draft|copying/i })).not.toBeInTheDocument();
    expect(pushMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Go to scheme list' }));
    expect(pushMock).toHaveBeenCalledWith('/admin/schemes');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a rejected promise (thrown) is also treated as unknown, never stuck', async () => {
    copyMock.mockRejectedValueOnce(new Error('boom'));
    openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Copy as draft' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/may have been made/);
  });

  it('on the list page, "Go to scheme list" reloads the list instead of navigating', async () => {
    const reload = vi.fn();
    copyMock.mockResolvedValueOnce({ success: false, error: 'Bad Gateway', status: 502 });
    openDialog({ onCheckList: reload });
    fireEvent.click(screen.getByRole('button', { name: 'Copy as draft' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Go to scheme list' }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(pushMock).not.toHaveBeenCalled();
  });
});

describe('CS8 — notes are session-scoped and shown only for a loaded scheme', () => {
  it('another login in this tab never sees them; not shown before the scheme loads', () => {
    saveCopyNotes('new-1', { newName: 'Copy of X', notes: NOTES as never });
    const { unmount } = render(<SchemeCopyNotesBanner schemeId="new-1" loaded={false} />);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    unmount();

    setUser('someone-else');
    const r2 = render(<SchemeCopyNotesBanner schemeId="new-1" loaded />);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    r2.unmount();

    setUser('op-1');
    render(<SchemeCopyNotesBanner schemeId="new-1" loaded />);
    expect(screen.getByRole('region', { name: /Copy of X/ })).toBeInTheDocument();
  });

  it('a different assumed brand (tenant switch) does not see them either', () => {
    saveCopyNotes('new-1', { newName: 'Copy of X', notes: NOTES as never });
    localStorage.setItem('assumedBrand', 'Other Brand');
    render(<SchemeCopyNotesBanner schemeId="new-1" loaded />);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('shows no banner for a scheme that was not just copied', () => {
    render(<SchemeCopyNotesBanner schemeId="some-other" loaded />);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});

describe('CS6 — wired into the scheme list', () => {
  it('each card has a Copy action for an operator, and none for a tenant admin', async () => {
    const list = {
      success: true,
      data: {
        schemes: [
          { id: 'a', code: 'A', name: 'Alpha', startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-02-01T00:00:00.000Z', status: 'ACTIVE', createdAt: '' },
          { id: 'b', code: 'B', name: 'Beta', startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-02-01T00:00:00.000Z', status: 'DRAFT', createdAt: '' },
        ],
        pagination: { page: 1, limit: 20, total: 2, pages: 1 },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => list, text: async () => JSON.stringify(list), headers: new Headers() })));
    const { default: SchemesPage } = await import('@/app/admin/schemes/page');

    const view = render(<SchemesPage />);
    expect(await screen.findByRole('button', { name: 'Copy scheme Alpha' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy scheme Beta' })).toBeInTheDocument();
    view.unmount();

    PERMS = { role: 'CLIENT_ADMIN', ready: true, granted: [] };
    render(<SchemesPage />);
    await screen.findByText('Alpha');
    expect(screen.queryByRole('button', { name: /copy scheme/i })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

// ── CS9: detail page shell ──────────────────────────────────────────────────
let LOADED: unknown = null;
vi.mock('@/components/admin/SchemeManager', () => ({
  SchemeManager: ({ onLoaded }: { onLoaded?: (s: unknown) => void }) => {
    React.useEffect(() => { onLoaded?.(LOADED); }, [onLoaded]);
    return <div data-testid="scheme-manager" />;
  },
}));
vi.mock('react', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('react');
  return {
    ...actual,
    use: (val: unknown) => (val && typeof val === 'object' && 'then' in (val as object) ? { id: 'new-1' } : actual.use(val as never)),
  };
});

describe('CS9 — detail page', () => {
  it('header Copy names the LOADED scheme and knows its image; banner shows for the loaded copy', async () => {
    LOADED = { id: 'new-1', name: 'Diwali Audit', imageUrl: 'https://cdn/x.png' };
    saveCopyNotes('new-1', { newName: 'Copy of Diwali Audit', notes: NOTES as never });
    const { default: Page } = await import('@/app/admin/schemes/[id]/page');
    render(<Page params={Promise.resolve({ id: 'new-1' })} />);
    // (Checked before opening the modal — an open modal hides the page behind it from a11y queries.)
    expect(await screen.findByRole('region', { name: /Copy of Diwali Audit/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy scheme Diwali Audit' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('The scheme image (shared, not duplicated)');
  });

  it('a scheme that fails to load (404 / other tenant): no Copy action, no banner', async () => {
    LOADED = null;
    saveCopyNotes('new-1', { newName: 'Copy of Diwali Audit', notes: NOTES as never });
    const { default: Page } = await import('@/app/admin/schemes/[id]/page');
    render(<Page params={Promise.resolve({ id: 'new-1' })} />);
    await screen.findByTestId('scheme-manager');
    expect(trigger()).not.toBeInTheDocument();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});
