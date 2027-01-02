/// <reference types="vitest/globals" />
/**
 * Scratch-card landing check (design §5.0 / §7.3 M1, owner OQ-16) — `useScratchLanding`.
 *   - reads GET /api/scratch/landing (NOT /api/admin/settings/features, which 403s for MIS_USER);
 *   - strict shape: anything but two booleans is a failure (never a guessed "not scratch-only");
 *   - two automatic retries, then `failed` (the layouts show a Retry screen — fail closed, for everyone);
 *   - GIFSY_ADMIN / GIFSY_STAFF are exempt in the admin/sales layouts (never redirected, so no request at all);
 *   - no stored user → no request (RequireAuth sends them to login).
 * Run: npx vitest run src/lib/__tests__/scratch-landing.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));
const userRef: { current: { role?: string } | null } = { current: { role: 'CLIENT_ADMIN' } };
vi.mock('@/lib/auth-client', () => ({ getStoredUser: () => userRef.current, logout: vi.fn() }));

import {
  useScratchLanding, parseScratchLanding, SCRATCH_LANDING_URL, ScratchLandingFailed, ScratchLandingPending, SCRATCH_PORTAL_HOME,
} from '@/lib/scratch-landing';
import { SCRATCH_HOME_PATH } from '@/app/scratch/scratch-nav';

function Probe(props: { exemptRoles?: readonly string[] }) {
  const s = useScratchLanding(props);
  return (
    <div>
      <p data-testid="status">{s.status}</p>
      <p data-testid="only">{s.status === 'ready' ? String(s.scratchOnly) : '-'}</p>
      <p data-testid="cards">{s.status === 'ready' ? String(s.scratchCards) : '-'}</p>
      <p data-testid="redirect">{String(s.redirectToScratch)}</p>
      <button onClick={s.retry}>again</button>
    </div>
  );
}

const ok = (data: unknown) => Promise.resolve({ success: true, data });
const fail = (status = 503) => Promise.resolve({ success: false, error: 'Service Unavailable', status });
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockReset();
  userRef.current = { role: 'CLIENT_ADMIN' };
});
afterEach(() => { vi.useRealTimers(); });

describe('parseScratchLanding — strict', () => {
  it('accepts exactly two booleans', () => {
    expect(parseScratchLanding({ scratchCards: false, scratchOnly: false })).toEqual({ scratchCards: false, scratchOnly: false });
    expect(parseScratchLanding({ scratchCards: true, scratchOnly: true })).toEqual({ scratchCards: true, scratchOnly: true });
  });
  it.each([[null], [undefined], [{}], [{ scratchCards: true }], [{ scratchCards: 'true', scratchOnly: false }], [[]]])(
    'rejects %j (unknown ≠ "not scratch-only")', (v) => {
      expect(parseScratchLanding(v)).toBeNull();
    });
});

describe('useScratchLanding', () => {
  it('flag-less tenant (Deoleo/Bajaj): one request to the landing URL → ready, false/false, no redirect', async () => {
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    render(<Probe />);
    expect(screen.getByTestId('status').textContent).toBe('pending');
    await flush();
    expect(screen.getByTestId('status').textContent).toBe('ready');
    expect(screen.getByTestId('only').textContent).toBe('false');
    expect(screen.getByTestId('redirect').textContent).toBe('false');
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(apiGet.mock.calls[0][0]).toBe(SCRATCH_LANDING_URL);
    expect(SCRATCH_LANDING_URL).toBe('/api/scratch/landing');
    // automatic read — never counted as user activity in the Usage Report
    expect(apiGet.mock.calls[0][1]).toEqual({ background: true });
  });

  it.each(['CLIENT_ADMIN', 'MIS_USER', 'SALES_SO', 'SALES_HO'])('scratch-only tenant, %s → redirectToScratch', async (role) => {
    userRef.current = { role };
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    render(<Probe />);
    await flush();
    expect(screen.getByTestId('redirect').textContent).toBe('true');
    expect(apiGet.mock.calls[0][0]).toBe('/api/scratch/landing');
  });

  it('mixed tenant (scratchCards on, scratchOnly off) → no redirect (no menu entry either — Phase 2)', async () => {
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: false }));
    render(<Probe />);
    await flush();
    expect(screen.getByTestId('status').textContent).toBe('ready');
    expect(screen.getByTestId('redirect').textContent).toBe('false');
  });

  it.each(['GIFSY_ADMIN', 'GIFSY_STAFF'])('%s is exempt by default: no request, ready, never redirected', async (role) => {
    userRef.current = { role };
    render(<Probe />);
    await flush();
    expect(apiGet).not.toHaveBeenCalled();
    expect(screen.getByTestId('status').textContent).toBe('ready');
    expect(screen.getByTestId('redirect').textContent).toBe('false');
  });

  it('exemptRoles=[] (the /scratch shell) → GIFSY_ADMIN reads the flags too', async () => {
    userRef.current = { role: 'GIFSY_ADMIN' };
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    render(<Probe exemptRoles={[]} />);
    await flush();
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('cards').textContent).toBe('true');
  });

  it('no stored user → no request, stays pending (RequireAuth sends them to login)', async () => {
    userRef.current = null;
    render(<Probe />);
    await flush();
    expect(apiGet).not.toHaveBeenCalled();
    expect(screen.getByTestId('status').textContent).toBe('pending');
  });

  it('error: 1 try + 2 automatic retries, then failed; retry() reads again and recovers', async () => {
    apiGet.mockImplementation(() => fail());
    render(<Probe />);
    await flush();
    expect(apiGet).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('status').textContent).toBe('failed');
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    fireEvent.click(screen.getByText('again'));
    await flush();
    expect(apiGet).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId('status').textContent).toBe('ready');
  });

  it('a malformed 200 body is a failure too (fail closed), and a later success on a retry recovers', async () => {
    apiGet
      .mockImplementationOnce(() => ok({ nope: 1 }))
      .mockImplementationOnce(() => ok({ scratchCards: true, scratchOnly: true }));
    render(<Probe />);
    await flush();
    expect(apiGet).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('redirect').textContent).toBe('true');
  });
});

describe('Spin the Wheel values in the landing answer', () => {
  function WheelProbe() {
    const s = useScratchLanding();
    return <p data-testid="wheel">{s.status === 'ready' ? [s.spinWheel, s.spinOnly, s.redirectToScratch, s.redirectToWheel].join() : s.status}</p>;
  }
  it.each([
    // [reply, "spinWheel,spinOnly,redirectToScratch,redirectToWheel"]
    [{ scratchCards: false, scratchOnly: false }, 'false,false,false,false'], // an older API: still a good answer
    [{ scratchCards: true, scratchOnly: true }, 'false,false,true,false'],
    [{ scratchCards: false, scratchOnly: false, spinWheel: 'true', spinOnly: 1 }, 'false,false,false,false'],
    [{ scratchCards: false, scratchOnly: false, spinWheel: true, spinOnly: false }, 'true,false,false,false'],
    [{ scratchCards: true, scratchOnly: false, spinWheel: true, spinOnly: false }, 'true,false,false,false'],
    [{ scratchCards: true, scratchOnly: true, spinWheel: true, spinOnly: false }, 'true,false,true,false'],
    [{ scratchCards: false, scratchOnly: false, spinWheel: true, spinOnly: true }, 'true,true,false,true'],
    // Refused by the console; if it were ever stored, scratch-only wins (never two redirects).
    [{ scratchCards: true, scratchOnly: true, spinWheel: true, spinOnly: true }, 'true,true,true,false'],
  ])('%j → %s', async (reply, expected) => {
    apiGet.mockImplementation(() => ok(reply));
    render(<WheelProbe />);
    await flush();
    expect(screen.getByTestId('wheel').textContent).toBe(expected);
    expect(apiGet).toHaveBeenCalledTimes(1);
  });

  it('wheel values never rescue an answer without the two scratch values (still strict)', async () => {
    apiGet.mockImplementation(() => ok({ spinWheel: true, spinOnly: true }));
    render(<WheelProbe />);
    await flush();
    expect(screen.getByTestId('wheel').textContent).toBe('failed');
  });

  it.each(['GIFSY_ADMIN', 'GIFSY_STAFF'])('%s (exempt): all false, no request', async (role) => {
    userRef.current = { role };
    render(<WheelProbe />);
    await flush();
    expect(screen.getByTestId('wheel').textContent).toBe('false,false,false,false');
    expect(apiGet).not.toHaveBeenCalled();
  });
});

describe('ScratchLandingPending + portal home', () => {
  it('a neutral status placeholder (no page content) while the check has not answered', () => {
    render(<ScratchLandingPending />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.getByTestId('scratch-landing-pending')).toBeInTheDocument();
  });
  it('scratch-only users land on the tile Home /scratch/home (owner 2026-12-07; Summary stays at /scratch/dashboard)', () => {
    expect(SCRATCH_PORTAL_HOME).toBe('/scratch/home');
    expect(SCRATCH_PORTAL_HOME).toBe(SCRATCH_HOME_PATH);
  });
});

describe('ScratchLandingFailed — the retry screen', () => {
  it('says what happened, offers Retry and Sign out', () => {
    const onRetry = vi.fn();
    render(<ScratchLandingFailed onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your workspace");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });
});
