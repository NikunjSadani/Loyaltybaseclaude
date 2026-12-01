/**
 * CopyScheme — the "Copy scheme" action, confirm dialog and the new-draft notes banner.
 *
 * CS1 visibility: shown only to users who may create schemes (GIFSY_ADMIN; GIFSY_STAFF with
 *     schemes:write once permissions are ready); hidden for staff without it, CLIENT_ADMIN,
 *     MIS_USER, and before staff permissions load.
 * CS2 confirm dialog states exactly what is / isn't copied; Cancel + Escape close it.
 * CS3 confirm → POST copy → notes stashed → navigate to the new draft's edit page → banner
 *     lists every note (grouped) → dismiss clears it.
 * CS4 double-click fires ONE request; buttons are disabled + "Copying…" while in flight.
 * CS5 error state: message shown in an alert, dialog stays open, retry works.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }));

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
import { clearCopyNotes } from '@/lib/scheme-copy-notes';

const NOTES = [
  { kind: 'ADJUSTED', message: 'Dates changed: the original ran A → B, which has already ended.' },
  { kind: 'NOT_COPIED', message: 'Outlet roster not copied — upload a roster for this scheme.' },
];

function okResponse(id = 'new-1') {
  return { success: true, data: { scheme: { id, status: 'DRAFT' }, sourceSchemeId: 'src-1', notes: NOTES } };
}

beforeEach(() => {
  PERMS = { role: 'GIFSY_ADMIN', ready: true, granted: [] };
  pushMock.mockReset();
  copyMock.mockReset();
  clearCopyNotes('new-1');
});

const trigger = () => screen.queryByRole('button', { name: /copy scheme/i });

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
  it('says exactly what is and is not copied; Cancel and Escape close without a request', () => {
    render(<CopySchemeButton schemeId="src-1" schemeName="Diwali Audit" />);
    fireEvent.click(trigger()!);
    const dialog = screen.getByRole('dialog', { name: 'Copy scheme' });
    expect(dialog).toHaveTextContent('“Copy of Diwali Audit”');
    expect(dialog).toHaveTextContent(/draft/i);
    expect(dialog).toHaveTextContent('The enrollment form');
    expect(dialog).toHaveTextContent('The audience rules');
    expect(dialog).toHaveTextContent('The WhatsApp confirmation setup');
    expect(dialog).toHaveTextContent('The outlet roster');
    expect(dialog).toHaveTextContent('Enrollments, submissions, photos and files');
    expect(dialog).toHaveTextContent('Broadcasts, report data and form version history');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(trigger()!);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(copyMock).not.toHaveBeenCalled();
  });
});

describe('CS3 — confirm → navigate → notes', () => {
  it('copies, navigates to the new draft edit page, and the banner there shows every note', async () => {
    copyMock.mockResolvedValue(okResponse('new-1'));
    render(<CopySchemeButton schemeId="src-1" schemeName="Diwali Audit" />);
    fireEvent.click(trigger()!);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as draft' }));

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/schemes/new-1'));
    expect(copyMock).toHaveBeenCalledWith('src-1');

    render(<SchemeCopyNotesBanner schemeId="new-1" />);
    const banner = await screen.findByRole('region', { name: /copy of “Diwali Audit”/i });
    expect(banner).toHaveTextContent('Changed in the copy');
    expect(banner).toHaveTextContent(NOTES[0].message);
    expect(banner).toHaveTextContent('Not copied');
    expect(banner).toHaveTextContent(NOTES[1].message);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss copy notes' }));
    expect(screen.queryByRole('region', { name: /copy of/i })).not.toBeInTheDocument();
  });

  it('shows no banner for a scheme that was not just copied', () => {
    render(<SchemeCopyNotesBanner schemeId="some-other" />);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});

describe('CS4 — loading + double-click', () => {
  it('fires ONE request on a double-click and disables the dialog while copying', async () => {
    let resolve!: (v: unknown) => void;
    copyMock.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<CopySchemeButton schemeId="src-1" schemeName="Diwali Audit" />);
    fireEvent.click(trigger()!);
    const confirmBtn = screen.getByRole('button', { name: 'Copy as draft' });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(copyMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /copying/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    // Escape while copying does not close the dialog.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => { resolve(okResponse('new-1')); });
    await waitFor(() => expect(pushMock).toHaveBeenCalledTimes(1));
  });
});

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode; [k: string]: unknown }) =>
    React.createElement('a', { href, ...rest }, children),
}));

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

describe('CS5 — error state', () => {
  it('shows the error, keeps the dialog open, does not navigate, and retry works', async () => {
    copyMock.mockResolvedValueOnce({ success: false, error: 'Scheme not found' });
    render(<CopySchemeButton schemeId="src-1" schemeName="Diwali Audit" />);
    fireEvent.click(trigger()!);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as draft' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Copy failed: Scheme not found');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(pushMock).not.toHaveBeenCalled();

    copyMock.mockResolvedValueOnce(okResponse('new-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/schemes/new-1'));
    expect(copyMock).toHaveBeenCalledTimes(2);
  });
});
