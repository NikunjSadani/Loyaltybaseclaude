/// <reference types="vitest/globals" />
/**
 * Vacant logins (owner-approved PLATFORM-WIDE 2026-12-22) — the hierarchy upload says LOUDLY which positions it saved as
 * VACANT (no phone / named "Vacant"): a per-row WARNING before the upload, and the server's `vacantWarning` as an amber
 * alert after it (never folded into the green success line, never silent).
 *
 * VW1: a "Vacant" SO row → the preview names it as saved VACANT; VW1b: a named no-phone row → "can't log in or approve"
 * VW2: after Confirm, the server's vacantWarning is shown in an amber alert and the list is re-read
 * VW3: no vacantWarning in the response → no amber alert
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { DEOLEO_HIERARCHY, getHierarchyChainHeaders, VACANT_NAME_WARNING, VACANT_NO_PHONE_WARNING } from '@/lib/employee-hierarchy';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/admin/hierarchy',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

// One chain row NSM → ZNM → RSM → ASM → SO ("Vacant", no phone) → XSR. xlsx is mocked: `read` + `sheet_to_json`
// hand the page this row exactly as a parsed sheet.
const HEADERS = getHierarchyChainHeaders(DEOLEO_HIERARCHY);
const CELLS: Record<string, [string, string, string]> = {
  XSR: ['X1', 'Ishaan', '9900000001'],
  SO: ['S1', 'Vacant', ''],
  ASM: ['A1', 'Anita', '9900000003'],
  RSM: ['R1', 'Ravi', '9900000004'],
  ZNM: ['Z1', 'Zubin', '9900000005'],
  NSM: ['N1', 'Neha', '9900000006'],
};
const ROW: Record<string, string> = {};
[...DEOLEO_HIERARCHY].sort((a, b) => a.level - b.level).forEach((l, i) => {
  const [id, name, phone] = CELLS[l.roleCode];
  ROW[HEADERS[i * 3]] = id;
  ROW[HEADERS[i * 3 + 1]] = name;
  ROW[HEADERS[i * 3 + 2]] = phone;
});

vi.mock('xlsx', () => ({
  read: vi.fn(() => ({ SheetNames: ['Hierarchy Chain'], Sheets: { 'Hierarchy Chain': {} } })),
  utils: {
    sheet_to_json: vi.fn(() => [ROW]),
    book_new: vi.fn(() => ({})),
    aoa_to_sheet: vi.fn(() => ({})),
    book_append_sheet: vi.fn(),
  },
  writeFile: vi.fn(),
  write: vi.fn(() => new ArrayBuffer(8)),
}));

import HierarchyPage from '../page';

const WARNING = '1 position named Vacant treated as vacant: S1 (SO). KYC approvals for their team go to the next manager up; enter the person\'s real name to give the position to someone.';

function mockFetch(putData: Record<string, unknown>, employees: unknown[] = []) {
  const calls: Array<{ url: string; method: string }> = [];
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url === '/api/admin/hierarchy-config' && init?.method === 'PUT') {
      return new Response(JSON.stringify({ success: true, data: putData }), { status: 200 });
    }
    if (url === '/api/admin/hierarchy-config') {
      return new Response(JSON.stringify({ success: true, data: { employees } }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
  }) as unknown as typeof fetch;
  return calls;
}

async function uploadFile() {
  const input = screen.getByTestId('hierarchy-upload-input') as HTMLInputElement;
  const file = new File([new Uint8Array([1, 2, 3])], 'h.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  fireEvent.change(input, { target: { files: [file] } });
  return screen.findByTestId('confirm-upload-btn', {}, { timeout: 4000 });
}

describe('hierarchy upload — vacant positions are called out loudly', () => {
  beforeEach(() => vi.clearAllMocks());

  it('VW1: a "Vacant" SO row with no phone carries the vacant warning in the preview', async () => {
    mockFetch({ message: 'Employee hierarchy saved', persisted: {} });
    render(<HierarchyPage />);
    await uploadFile();
    // Up-front summary naming the position…
    const preview = await screen.findByTestId('hierarchy-vacant-preview');
    expect(preview).toHaveTextContent('1 position named “Vacant” will be saved as VACANT');
    expect(preview).toHaveTextContent('S1');
    expect(preview).not.toHaveTextContent('no phone');
    // …and the row's own reason when opened.
    fireEvent.click(screen.getByText('S1').closest('button')!);
    expect(await screen.findByText(VACANT_NAME_WARNING)).toBeInTheDocument();
  });

  it('VW1b: a NAMED person with no phone is NOT vacant — the preview says they can\'t log in or approve until a phone is added', async () => {
    mockFetch({ message: 'Employee hierarchy saved', persisted: {} });
    ROW[HEADERS[3 + 1]] = 'Ramesh'; // the SO row's name (SO is the 2nd level: columns 3..5)
    try {
      render(<HierarchyPage />);
      await uploadFile();
      const preview = await screen.findByTestId('hierarchy-vacant-preview');
      expect(preview).toHaveTextContent("1 employee has no phone — they can't log in or approve until a phone is added: S1");
      expect(preview).not.toHaveTextContent('will be saved as VACANT');
      fireEvent.click(screen.getByText('S1').closest('button')!);
      expect(await screen.findByText(VACANT_NO_PHONE_WARNING)).toBeInTheDocument();
    } finally {
      ROW[HEADERS[3 + 1]] = 'Vacant';
    }
  });

  it('VW2: after Confirm, the server vacantWarning shows in an amber alert and the list is re-read', async () => {
    const calls = mockFetch({ message: `Employee hierarchy saved. ${WARNING}`, vacantWarning: WARNING, persisted: {} });
    render(<HierarchyPage />);
    fireEvent.click(await uploadFile());
    const alert = await screen.findByTestId('hierarchy-vacant-warning', {}, { timeout: 4000 });
    expect(alert).toHaveAttribute('role', 'status'); // persistent notice → status, not alert
    expect(alert).toHaveTextContent('1 position named Vacant treated as vacant');
    expect(alert).toHaveTextContent('S1 (SO)');
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/admin/hierarchy-config' && c.method === 'GET').length).toBeGreaterThanOrEqual(2));
    fireEvent.click(screen.getByRole('button', { name: /dismiss vacant positions notice/i }));
    expect(screen.queryByTestId('hierarchy-vacant-warning')).not.toBeInTheDocument();
  });

  it('VW3: no vacantWarning in the response → no amber alert', async () => {
    mockFetch({ message: 'Employee hierarchy saved', persisted: {} });
    render(<HierarchyPage />);
    fireEvent.click(await uploadFile());
    await screen.findByText(/Upload confirmed/i, {}, { timeout: 4000 });
    expect(screen.queryByTestId('hierarchy-vacant-warning')).not.toBeInTheDocument();
  });
  it('VW5: an EXISTING ACTIVE login named "Vacant" → named with a masked phone, "will be closed and signed out", Confirm needs the tick', async () => {
    // The saved list already has S1 as an ACTIVE login named "Vacant" with a real-looking phone (the prod shape).
    const saved = [
      { id: 'S1', tenantId: 'deoleo', roleCode: 'SO', roleLabel: 'SO', reportsToId: 'A1', hierarchyPath: '/S1/', name: 'Vacant', mobile: '9811111111', status: 'ACTIVE' },
    ];
    mockFetch({ message: 'Employee hierarchy saved', persisted: {} }, saved);
    render(<HierarchyPage />);
    await screen.findByText('S1');
    const confirm = await uploadFile();
    const notice = await screen.findByTestId('hierarchy-closing-logins');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent('1 active login will be closed because the name is “Vacant”');
    expect(notice).toHaveTextContent('the phone will NOT be saved; their login will be closed and signed out');
    expect(notice).toHaveTextContent('S1 · Vacant · ••••••••11');
    expect(notice).not.toHaveTextContent('9811111111');
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByTestId('hierarchy-closing-ack'));
    expect(confirm).not.toBeDisabled();
  });

  it('VW6: no existing login named "Vacant" → no closing notice, Confirm enabled', async () => {
    mockFetch({ message: 'Employee hierarchy saved', persisted: {} });
    render(<HierarchyPage />);
    const confirm = await uploadFile();
    expect(screen.queryByTestId('hierarchy-closing-logins')).not.toBeInTheDocument();
    expect(confirm).not.toBeDisabled();
  });
});
