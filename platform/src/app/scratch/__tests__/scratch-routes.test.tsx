/// <reference types="vitest/globals" />
/**
 * /scratch routing (owner 2026-11-30 Lane B #5): /scratch → /scratch/dashboard; /scratch/setup → /scratch/setup/campaigns;
 * the dashboard placeholder renders (WP-W7 builds the real page).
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
  it('/scratch redirects to /scratch/dashboard', () => {
    ScratchRoot();
    expect(redirectSpy).toHaveBeenCalledWith('/scratch/dashboard');
  });
  it('/scratch/setup redirects to /scratch/setup/campaigns', () => {
    ScratchSetupRoot();
    expect(redirectSpy).toHaveBeenCalledWith('/scratch/setup/campaigns');
  });
  it('/scratch/dashboard renders the placeholder', () => {
    render(<ScratchDashboardPage />);
    expect(screen.getByText('Scratch cards')).toBeInTheDocument();
  });
});
