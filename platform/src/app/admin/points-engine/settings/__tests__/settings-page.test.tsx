/// <reference types="vitest/globals" />
/**
 * Points Engine — Settings page.
 *  - PE-S1: GIFSY_ADMIN sees editable toggles + a Save button, reflecting the loaded flags.
 *  - PE-S2: CLIENT_ADMIN sees a read-only "managed by Gifsy" view with NO Save button.
 *  - PE-S3: a load failure shows an explicit error state (Try again), no fabricated toggles.
 *  - PE-S4: saving posts the current flags via setSettings and shows "Saved".
 */

import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import SettingsPage from '../page';
import { getSettings, setSettings } from '@/lib/points-engine/api';
import { useAdminSession } from '@/lib/admin-session';

vi.mock('@/lib/points-engine/api', () => ({ getSettings: vi.fn(), setSettings: vi.fn() }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: vi.fn() }));

const asGifsy = () =>
  (useAdminSession as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Gifsy', userId: '', canManageSchemes: true,
  });
const asClient = () =>
  (useAdminSession as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    role: 'CLIENT_ADMIN', clientId: 'deoleo', name: 'CA', userId: '', canManageSchemes: false,
  });

beforeEach(() => {
  vi.clearAllMocks();
  (getSettings as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    success: true, data: { clientId: 'deoleo', enabled: true, directCreditEnabled: false },
  });
  (setSettings as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    success: true, data: { clientId: 'deoleo', enabled: true, directCreditEnabled: true },
  });
});

describe('Points Engine settings page', () => {
  it('PE-S1: GIFSY_ADMIN sees editable toggles + Save', async () => {
    asGifsy();
    render(<SettingsPage />);
    expect(await screen.findByRole('button', { name: /save changes/i })).toBeInTheDocument();
    const switches = await screen.findAllByRole('switch');
    expect(switches).toHaveLength(3);
    expect(switches.every((s) => !s.hasAttribute('disabled'))).toBe(true); // engine on → all enabled
  });

  it('PE-S2: CLIENT_ADMIN sees a read-only managed-by-Gifsy view, no Save', async () => {
    asClient();
    render(<SettingsPage />);
    expect(await screen.findByText(/managed by gifsy/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save changes/i })).not.toBeInTheDocument();
    screen.getAllByRole('switch').forEach((s) => expect(s).toBeDisabled());
  });

  it('PE-S3: a load failure shows an error state', async () => {
    asGifsy();
    (getSettings as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ success: false, error: 'boom' });
    render(<SettingsPage />);
    expect(await screen.findByText(/couldn.t load points engine settings/i)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('PE-S4: saving posts the flags and shows Saved', async () => {
    asGifsy();
    render(<SettingsPage />);
    expect(await screen.findByRole('button', { name: /save changes/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(setSettings).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/^saved$/i)).toBeInTheDocument();
  });

  it('PE-S5: both toggles are disabled while a save is in flight', async () => {
    asGifsy();
    let resolveSave!: (v: unknown) => void;
    (setSettings as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise((res) => {
        resolveSave = res;
      }),
    );
    render(<SettingsPage />);
    expect(await screen.findByRole('button', { name: /save changes/i })).toBeInTheDocument();
    // Engine is on in the loaded data, so before saving both switches are enabled.
    expect(screen.getAllByRole('switch').every((s) => !s.hasAttribute('disabled'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() =>
      expect(screen.getAllByRole('switch').every((s) => s.hasAttribute('disabled'))).toBe(true),
    );

    resolveSave({ success: true, data: { clientId: 'deoleo', enabled: true, directCreditEnabled: true } });
    expect(await screen.findByText(/^saved$/i)).toBeInTheDocument();
  });
});

describe('Points Engine settings — first live month (imported-months guard)', () => {
  it('PE-S6: an untouched first live month is NOT sent (a stale page never overwrites it); an edit is sent', async () => {
    asGifsy();
    (getSettings as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true, data: { clientId: 'bajaj', enabled: true, directCreditEnabled: false, firstLiveMonth: '2026-11' },
    });
    render(<SettingsPage />);
    const save = await screen.findByRole('button', { name: /save changes/i });
    fireEvent.click(save);
    await waitFor(() => expect(setSettings).toHaveBeenCalledTimes(1));
    expect((setSettings as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).not.toHaveProperty('firstLiveMonth');
    fireEvent.change(screen.getByLabelText('Points engine first live month'), { target: { value: '2026-12' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(setSettings).toHaveBeenCalledTimes(2));
    expect((setSettings as unknown as ReturnType<typeof vi.fn>).mock.calls[1][0]).toEqual(expect.objectContaining({ firstLiveMonth: '2026-12' }));
  });
});

describe('Points Engine settings — returns can make points negative (owner 2026-12-21)', () => {
  const NEG = 'Returns can make points negative (rate rules)';

  it('PE-S7: GIFSY_ADMIN can toggle it; untouched = NOT sent, flipped = sent', async () => {
    asGifsy();
    (getSettings as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true, data: { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: false },
    });
    (setSettings as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (b: Record<string, unknown>) => ({
      success: true, data: { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: b.allowNegativeRatePoints ?? false },
    }));
    render(<SettingsPage />);
    const toggle = await screen.findByRole('switch', { name: NEG });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).not.toBeDisabled();
    expect(screen.getByTestId('negative-points-help').textContent).toMatch(/−10 cases × 5 = −50/);
    expect(screen.getByTestId('negative-points-help').textContent).toMatch(/Nothing is deducted automatically/);

    // Save without touching it → the field is omitted (server keeps the stored value).
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(setSettings).toHaveBeenCalledTimes(1));
    expect((setSettings as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).not.toHaveProperty('allowNegativeRatePoints');
    await screen.findByText(/^saved$/i);

    fireEvent.click(screen.getByRole('switch', { name: NEG }));
    expect(screen.getByRole('switch', { name: NEG })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(setSettings).toHaveBeenCalledTimes(2));
    expect((setSettings as unknown as ReturnType<typeof vi.fn>).mock.calls[1][0]).toEqual(
      expect.objectContaining({ allowNegativeRatePoints: true }),
    );
    // After a successful save the "changed" flag resets → the next save omits it again.
    await screen.findByText(/^saved$/i);
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(setSettings).toHaveBeenCalledTimes(3));
    expect((setSettings as unknown as ReturnType<typeof vi.fn>).mock.calls[2][0]).not.toHaveProperty('allowNegativeRatePoints');
  });

  it('PE-S8: CLIENT_ADMIN sees the current state read-only', async () => {
    asClient();
    (getSettings as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true, data: { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true },
    });
    render(<SettingsPage />);
    const toggle = await screen.findByRole('switch', { name: NEG });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(toggle).toBeDisabled();
    expect(screen.queryByRole('button', { name: /save changes/i })).not.toBeInTheDocument();
  });

  it('PE-S9: a response without the field shows it OFF (older server / default)', async () => {
    asGifsy();
    render(<SettingsPage />);
    expect(await screen.findByRole('switch', { name: NEG })).toHaveAttribute('aria-checked', 'false');
  });
});