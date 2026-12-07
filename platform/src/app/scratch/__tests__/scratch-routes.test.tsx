/// <reference types="vitest/globals" />
/**
 * /scratch routing (owner 2026-11-30 Lane B #5; 2026-12-07 tile Home): /scratch → /scratch/home; /scratch/setup → /scratch/setup/campaigns;
 * the dashboard page renders (WP-W7 — its behaviour is covered in dashboard/__tests__).
 * Run: npx vitest run src/app/scratch/__tests__/scratch-routes.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const redirectSpy = vi.fn();
vi.mock('next/navigation', () => ({ redirect: (p: string) => redirectSpy(p) }));

import ScratchRoot from '../page';
import ScratchSetupRoot from '../setup/page';
import ScratchDashboardPage from '../dashboard/page';

beforeEach(() => redirectSpy.mockClear());

describe('/scratch routes', () => {
  it('/scratch redirects to the tile Home /scratch/home (owner 2026-12-07)', () => {
    ScratchRoot();
    expect(redirectSpy).toHaveBeenCalledWith('/scratch/home');
  });
  it('/scratch/setup redirects to /scratch/setup/campaigns', () => {
    ScratchSetupRoot();
    expect(redirectSpy).toHaveBeenCalledWith('/scratch/setup/campaigns');
  });
  it('/scratch/dashboard renders (waits for /scratch/me outside the portal shell)', () => {
    render(<ScratchDashboardPage />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading your scratch cards…');
  });
});
