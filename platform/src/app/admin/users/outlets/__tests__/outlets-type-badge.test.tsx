/**
 * Admin Outlets list — the row's type badge. The API sends the tenant LABEL as `outletType` (displayName ?? code);
 * the badge shows it as-is and keeps the CODE-keyed colour (Bajaj BSC → WHOLESALER's blue). Deoleo (no override:
 * label === code) renders exactly as before.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('xlsx', () => ({
  utils: { book_new: vi.fn(() => ({})), aoa_to_sheet: vi.fn(() => ({})), book_append_sheet: vi.fn() },
  write: vi.fn(() => new Uint8Array([1, 2, 3])),
  writeFile: vi.fn(),
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import OutletsPage from '../page';

function outletRow(id: string, outletType: string) {
  return {
    outletId: id, outletName: `Outlet ${id}`, outletType, programName: '', programCategory: '',
    beat: '', distributorId: '', city: 'Mumbai', state: 'MH', metro: false,
    xsrId: 'ISR-1', xsrName: 'Anil', kycStatus: 'APPROVED', isActive: true, addedDate: '2026-05-01',
  };
}

function serve(rows: ReturnType<typeof outletRow>[], outletTypes: Array<{ code: string; label: string }>) {
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/api/admin/outlets?')) {
      return Promise.resolve({
        json: () => Promise.resolve({ success: true, data: { outlets: rows, outletTypes, pagination: { page: 1, limit: 50, total: rows.length, pages: 1 } } }),
      });
    }
    return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { outlets: [], employees: [] } }) });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem('token', 't');
});

const badge = async (text: string) => {
  await screen.findAllByTestId('outlet-row');
  return screen.getAllByText(text).find((el) => el.tagName === 'SPAN' && el.className.includes('rounded-full'))!;
};

describe('Outlets list — type badge', () => {
  it('Bajaj: shows the label (BSC / RLP) with the code-keyed colour', async () => {
    serve([outletRow('OUT-1', 'BSC'), outletRow('OUT-2', 'RLP')], [{ code: 'SSS', label: 'RLP' }, { code: 'WHOLESALER', label: 'BSC' }]);
    render(<OutletsPage />);
    const bsc = await badge('BSC');
    expect(bsc.className).toContain('bg-blue-50 text-blue-700'); // WHOLESALER's colour, not the grey fallback
    expect((await badge('RLP')).className).toContain('bg-gray-100 text-gray-600'); // SSS's colour
  });

  it('Deoleo (no override): the code shows with its colour, unchanged', async () => {
    serve([outletRow('OUT-1', 'WHOLESALER')], [{ code: 'SSS', label: 'SSS' }, { code: 'WHOLESALER', label: 'WHOLESALER' }]);
    render(<OutletsPage />);
    expect((await badge('WHOLESALER')).className).toContain('bg-blue-50 text-blue-700');
  });
});
