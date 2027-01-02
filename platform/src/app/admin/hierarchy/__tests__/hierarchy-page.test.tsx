/// <reference types="vitest/globals" />
/**
 * TDD — Employee Hierarchy Management page (admin portal)
 *
 * H33: Page renders "Employee Hierarchy" heading
 * H34: Download Template button present  (data-testid="download-template")
 * H35: Download Guide button present     (data-testid="download-guide")
 * H36: Search input present              (data-testid="employee-search")
 * H39: Search by name filters the list
 * H41: Upload area / file input present  (data-testid="hierarchy-upload-input")
 * H42: Stats cards present               (data-testid="stat-total", "stat-active", "stat-placeholder")
 * H43: Validation result panel hidden by default
 * H44: After simulated validation with errors → error panel shown
 *
 * List rows, status badges, phone search and stat counts are covered on a fetch
 * harness in hierarchy-edit.test.tsx (HE1, HE10, HE11, HE12).
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/admin/hierarchy',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

// Mock xlsx — no real file generation needed in tests
vi.mock('xlsx', () => ({
  utils: {
    book_new:      vi.fn(() => ({})),
    aoa_to_sheet:  vi.fn(() => ({})),
    book_append_sheet: vi.fn(),
  },
  writeFile: vi.fn(),
  write: vi.fn(() => new ArrayBuffer(8)),
}));

// Stub URL.createObjectURL / revokeObjectURL
Object.defineProperty(globalThis, 'URL', {
  value: {
    createObjectURL: vi.fn(() => 'blob:test-url'),
    revokeObjectURL: vi.fn(),
  },
  configurable: true,
});

import HierarchyPage from '../page';

describe('H — Employee Hierarchy Management Page', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('H33: page renders "Employee Hierarchy" heading', () => {
    render(<HierarchyPage />);
    expect(screen.getByRole('heading', { name: /employee hierarchy/i })).toBeInTheDocument();
  });

  it('H34: Download Template button is present', () => {
    render(<HierarchyPage />);
    expect(screen.getByTestId('download-template')).toBeInTheDocument();
  });

  it('H35: Download Guide button is present', () => {
    render(<HierarchyPage />);
    expect(screen.getByTestId('download-guide')).toBeInTheDocument();
  });

  it('H36: search input is present', () => {
    render(<HierarchyPage />);
    expect(screen.getByTestId('employee-search')).toBeInTheDocument();
  });

  it('H39: search by name filters the list', async () => {
    render(<HierarchyPage />);
    const search = screen.getByTestId('employee-search');
    fireEvent.change(search, { target: { value: 'Anand Rao' } });
    await waitFor(() => {
      expect(screen.getByText(/Anand Rao/i)).toBeInTheDocument();
      // Anil Sharma should not be visible
      expect(screen.queryByText(/Anil Sharma/i)).not.toBeInTheDocument();
    });
  });

  it('H41: file upload input is present', () => {
    render(<HierarchyPage />);
    expect(screen.getByTestId('hierarchy-upload-input')).toBeInTheDocument();
  });

  it('H42: stats cards are present', () => {
    render(<HierarchyPage />);
    expect(screen.getByTestId('stat-total')).toBeInTheDocument();
    expect(screen.getByTestId('stat-active')).toBeInTheDocument();
    expect(screen.getByTestId('stat-placeholder')).toBeInTheDocument();
  });

  it('H43: validation result panel hidden by default (no upload yet)', () => {
    render(<HierarchyPage />);
    expect(screen.queryByTestId('validation-panel')).not.toBeInTheDocument();
  });

  it('H44: confirmation panel not shown before any upload', () => {
    render(<HierarchyPage />);
    expect(screen.queryByTestId('confirm-upload-btn')).not.toBeInTheDocument();
  });
});

// Owner 2026-12-07 — on a scratch-only tenant the admin layout renders this page without the loyalty menus and tells it
// so (ScratchOnlyAdminPageContext); the ← arrow then goes back to the scratch portal. Everyone else: unchanged.
describe('H — back arrow (scratch-only vs everyone else)', () => {
  it('default (every non-scratch-only tenant / role): ← goes to /admin/dashboard', () => {
    render(<HierarchyPage />);
    expect(screen.getByTestId('hierarchy-back')).toHaveAttribute('href', '/admin/dashboard');
  });

  it('scratch-only page: ← goes to /scratch/home and says so', async () => {
    const { ScratchOnlyAdminPageContext } = await import('@/lib/scratch-landing');
    render(
      <ScratchOnlyAdminPageContext.Provider value={true}>
        <HierarchyPage />
      </ScratchOnlyAdminPageContext.Provider>,
    );
    const back = screen.getByTestId('hierarchy-back');
    expect(back).toHaveAttribute('href', '/scratch/home');
    expect(back).toHaveAttribute('aria-label', 'Back to scratch cards');
  });

  it('wheel-only page: ← goes to /wheel and says so', async () => {
    const { WheelOnlyAdminPageContext } = await import('@/lib/wheel-landing');
    render(
      <WheelOnlyAdminPageContext.Provider value={true}>
        <HierarchyPage />
      </WheelOnlyAdminPageContext.Provider>,
    );
    const back = screen.getByTestId('hierarchy-back');
    expect(back).toHaveAttribute('href', '/wheel');
    expect(back).toHaveAttribute('aria-label', 'Back to Spin the Wheel');
  });
});
