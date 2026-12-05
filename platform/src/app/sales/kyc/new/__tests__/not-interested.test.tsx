/**
 * TDD tests — "Not Interested" flow (redesigned)
 *
 * The NI action has moved from per-outlet button inside the dropdown
 * to a single page-level button below the Continue button.
 *
 * NI1 : Outlet dropdown rows do NOT contain any "Not Interested" button
 * NI2 : A "Not Interested" button exists below the Continue button
 * NI3 : NI button is disabled when no outlet is selected
 *
 * Cleaned 2026-12-05 (mock-era quarantine removed): NI4/NI10/NI11/NI12 (enabled state, POST body, outlet dropped,
 * toast) are covered by not-interested-blocked.test.tsx; NI5 (Re-KYC hides NI) by rekyc-skip-outlet-step.test.tsx;
 * NI7–NI9 (modal copy + Cancel) were PORTED into not-interested-blocked.test.tsx; NI6 is implied by NI7–NI9.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach } from 'vitest';

// requireLocation is DEFAULT ON since 2026-11-21 (LOCATION-GATE.md). These pre-gate cases model a tenant with the
// explicit emergency off (`requireLocation: false`) at the ONE shared seam, so their flows stay byte-identical.
// The default-ON / explicit-true paths are covered by the *location-gate* tests.
vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import NewKYCPage from '../page';

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true }) });
});

/* ─── NI1: No NI button inside dropdown rows ─────────────────────────────────── */

describe('NI1 — dropdown rows have no Not Interested button', () => {
  it('opening the dropdown shows no per-outlet "Not Interested" button in the rows', async () => {
    const user = userEvent.setup();
    render(<NewKYCPage />);
    await user.click(screen.getByTestId('outlet-dropdown-trigger'));

    // No per-outlet NI buttons (old pattern: data-testid="not-interested-<outletId>")
    expect(screen.queryByTestId('not-interested-OUT-2026-001')).not.toBeInTheDocument();
    expect(screen.queryByTestId('not-interested-OUT-2026-002')).not.toBeInTheDocument();
    expect(screen.queryByTestId('not-interested-OUT-2026-003')).not.toBeInTheDocument();
  });
});

/* ─── NI2–NI3: NI button location and state ──────────────────────────────────── */

describe('NI2–NI3 — NI button location and disabled state', () => {
  it('NI2: a "Not Interested" button exists on the outlet selection step', () => {
    render(<NewKYCPage />);
    expect(screen.getByTestId('ni-btn')).toBeInTheDocument();
  });

  it('NI3: NI button is disabled when no outlet is selected', () => {
    render(<NewKYCPage />);
    expect(screen.getByTestId('ni-btn')).toBeDisabled();
  });
});
