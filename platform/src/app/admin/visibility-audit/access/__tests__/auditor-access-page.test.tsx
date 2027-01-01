/// <reference types="vitest/globals" />
/**
 * /admin/visibility-audit/access — "Auditor access": role matrix (head office / Gifsy manage; MIS / others get a note
 * and no call; switch-off tenant gets the server refusal), give access (confirm → one POST), turn off (confirm +
 * optional note → DELETE with the note), refusal shown loudly + list re-read, automatic turn-off shown with its words.
 * Run: npx vitest run src/app/admin/visibility-audit/access
 */
import React from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AuditorGrantListResponse, AuditorGrantRow } from '@/lib/visibility-audit';

const session = vi.hoisted(() => ({ current: { role: 'CLIENT_ADMIN', name: 'HO', userId: 'ho', canManageSchemes: false } as Record<string, unknown> }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => session.current }));

import Page from '../page';

const grant = (over: Partial<AuditorGrantRow> = {}): AuditorGrantRow => ({
  userId: 'u1',
  name: 'Meera',
  // The server sends phones masked to the last 4 digits (maskAuditorPhone).
  phone: 'XXXXXX3210',
  email: null,
  active: true,
  grantedAt: '2027-01-01T05:00:00.000Z',
  grantedBy: { id: 'ho', name: 'Head', role: 'CLIENT_ADMIN' },
  revokedAt: null,
  revokedBy: null,
  revokedReason: null,
  revokedText: null,
  ...over,
});
const listOf = (grants: AuditorGrantRow[], eligible: AuditorGrantListResponse['eligibleUsers'] = []): AuditorGrantListResponse => ({ grants, eligibleUsers: eligible });

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
const fail = (message: string, status: number) => ({ ok: false, status, json: async () => ({ success: false, error: message }) });
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  session.current = { role: 'CLIENT_ADMIN', name: 'HO', userId: 'ho', canManageSchemes: false };
});
afterEach(() => vi.unstubAllGlobals());

describe('/admin/visibility-audit/access', () => {
  it.each(['MIS_USER', 'GIFSY_STAFF', 'SALES_ASM'])('%s: a plain note, no API call', async (role) => {
    session.current = { ...session.current, role };
    render(<Page />);
    expect(await screen.findByTestId('access-role-note')).toHaveTextContent('Head office chooses who is a Visibility Auditor');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('switch off: the server refusal is shown, nothing to manage', async () => {
    fetchMock.mockResolvedValue(fail('Visibility campaigns are not turned on for this client.', 403));
    render(<Page />);
    expect(await screen.findByTestId('access-refused')).toHaveTextContent('Visibility campaigns are not turned on for this client.');
    expect(screen.queryByRole('button', { name: 'Give access' })).not.toBeInTheDocument();
  });

  it('lists auditors (who gave access, when, masked mobile) and automatic turn-offs with their words', async () => {
    fetchMock.mockResolvedValue(
      ok(listOf([grant(), grant({ userId: 'u2', name: 'Old', revokedAt: '2027-01-02T05:00:00.000Z', revokedReason: 'USER_DEACTIVATED', revokedText: 'Turned off automatically: user was deactivated' })])),
    );
    render(<Page />);
    const row = await screen.findByTestId('grant-u1');
    expect(row).toHaveTextContent('Mobile ending 3210');
    expect(row).not.toHaveTextContent('XXXXXX');
    expect(row).toHaveTextContent('given by Head (Head office)');
    expect(screen.getByTestId('past-u2')).toHaveTextContent('Turned off automatically: user was deactivated');
    expect(screen.getByTestId('access-no-eligible')).toBeInTheDocument();
  });

  it('give access: confirm dialog says what they get; one POST however fast the clicks; success + re-read', async () => {
    let granted = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        granted = true;
        return ok({ grant: grant({ userId: 'u3', name: 'Neha' }) });
      }
      return ok(granted ? listOf([grant({ userId: 'u3', name: 'Neha' })]) : listOf([], [{ userId: 'u3', name: 'Neha', phone: null, email: 'neha@x.in' }]));
    });
    render(<Page />);
    const give = await screen.findByRole('button', { name: 'Give access' });
    expect(give).toBeDisabled();
    fireEvent.change(screen.getByLabelText('MIS user'), { target: { value: 'u3' } });
    fireEvent.click(give);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Make Neha a Visibility Auditor?');
    expect(dialog).toHaveTextContent('see every visibility capture of this client — standing and campaign');
    const confirm = within(dialog).getByRole('button', { name: 'Give access' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByTestId('access-outcome')).toHaveTextContent('Neha is now a Visibility Auditor.');
    const posts = fetchMock.mock.calls.filter(([, i]) => (i as RequestInit | undefined)?.method === 'POST');
    expect(posts.length).toBe(1);
    expect(posts[0][0]).toBe('/api/visibility/audit/grants');
    expect(JSON.parse(String((posts[0][1] as RequestInit).body))).toEqual({ userId: 'u3' });
    expect(await screen.findByTestId('grant-u3')).toBeInTheDocument();
  });

  it('turn off: confirm with an optional note → DELETE carries the note', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return ok({ grant: grant({ revokedAt: '2027-01-02T05:00:00.000Z', revokedText: 'Turned off by Head' }) });
      return ok(listOf([grant()]));
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off access: Meera' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('can no longer see or decide visibility captures');
    fireEvent.change(within(dialog).getByLabelText(/Why \(optional/), { target: { value: 'Moved team' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off access' }));
    expect(await screen.findByTestId('access-outcome')).toHaveTextContent('Meera is no longer a Visibility Auditor.');
    const del = fetchMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'DELETE')!;
    expect(del[0]).toBe('/api/visibility/audit/grants/u1');
    expect(JSON.parse(String((del[1] as RequestInit).body))).toEqual({ reason: 'Moved team' });
  });

  it('turn off refused: the dialog stays open with the server words, the typed note is KEPT, the list is re-read; the confirm is red', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return fail('Something went wrong (error 500). Please try again.', 500);
      return ok(listOf([grant()]));
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off access: Meera' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Turn off access' });
    expect(confirm.className).toMatch(/red/);
    fireEvent.change(within(dialog).getByLabelText(/Why \(optional/), { target: { value: 'Moved team' } });
    const listReadsBefore = fetchMock.mock.calls.filter(([, i]) => !(i as RequestInit | undefined)?.method).length;
    fireEvent.click(confirm);
    const err = await within(dialog).findByTestId('revoke-error');
    expect(err).toHaveAttribute('role', 'alert');
    expect(err).toHaveTextContent('Nothing was changed for Meera: Something went wrong');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Why \(optional/)).toHaveValue('Moved team');
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, i]) => !(i as RequestInit | undefined)?.method).length).toBeGreaterThan(listReadsBefore));
  });

  it('loading is announced with readable text', async () => {
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    render(<Page />);
    const loading = await screen.findByTestId('access-loading');
    expect(loading).toHaveAttribute('aria-live', 'polite');
    expect(loading).toHaveTextContent('Loading auditors…');
  });

  it('a refusal is loud (alert, nothing changed + server words) and the list is re-read', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return fail('This user already has Visibility Auditor access.', 409);
      return ok(listOf([], [{ userId: 'u3', name: 'Neha', phone: null, email: null }]));
    });
    render(<Page />);
    fireEvent.change(await screen.findByLabelText('MIS user'), { target: { value: 'u3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Give access' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Give access' }));
    const out = await screen.findByTestId('access-outcome');
    expect(out).toHaveAttribute('role', 'alert');
    expect(out).toHaveTextContent('Nothing was changed for Neha: This user already has Visibility Auditor access.');
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, i]) => !(i as RequestInit | undefined)?.method).length).toBeGreaterThanOrEqual(2));
  });

  it('Gifsy admin (assumed) manages too; load error has Retry', async () => {
    session.current = { ...session.current, role: 'GIFSY_ADMIN' };
    fetchMock.mockResolvedValueOnce(fail('Something went wrong (error 500). Please try again.', 500)).mockResolvedValue(ok(listOf([grant()])));
    render(<Page />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load Auditor access");
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('grant-u1')).toBeInTheDocument();
    expect(screen.getByText(/this client’s MIS users/)).toBeInTheDocument();
  });
});
