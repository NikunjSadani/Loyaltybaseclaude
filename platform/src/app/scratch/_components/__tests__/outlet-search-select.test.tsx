/// <reference types="vitest/globals" />
/**
 * Outlet search dropdown (redeem screen, "Outlet beats + ISR mapping" switch — owner 2026-12-07, Pladis): server search,
 * latest-request-wins, accessible combobox + keyboard, blank-ID outlets shown "— (new, no ID yet)", and the
 * "Not in the list → add a new outlet (name + beat name)" path.
 * Run: npx vitest run src/app/scratch/_components/__tests__/outlet-search-select.test.tsx
 */
import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { OutletSearchSelect, type OutletSearchSelection } from '../outlet-search-select';
import type { ScratchOutletSearchRow, ScratchOutletSearchResult } from '@/lib/scratch/outlets';

const row = (over: Partial<ScratchOutletSearchRow>): ScratchOutletSearchRow => ({
  id: 'o1',
  outletCode: 'A100',
  noIdYet: false,
  name: 'Sharma Stores',
  beatId: null,
  beatName: 'Andheri Mon',
  inList: true,
  mapped: 'YOU',
  cumulativeCases: '0',
  cardsIssued: 0,
  ...over,
});

type R = { ok: true; data: ScratchOutletSearchResult } | { ok: false; message: string };
const ok = (rows: ScratchOutletSearchRow[], hasMore = false, q = ''): R => ({ ok: true, data: { q, rows, hasMore } });

function Harness({ search, onChange, isr }: { search: ReturnType<typeof vi.fn>; onChange?: (v: OutletSearchSelection | null) => void; isr?: boolean }) {
  const [v, setV] = useState<OutletSearchSelection | null>(null);
  return (
    <OutletSearchSelect
      campaignId="c1"
      value={v}
      debounceMs={5}
      creatorIsIsr={isr}
      search={search as never}
      onChange={(x) => {
        setV(x);
        onChange?.(x);
      }}
    />
  );
}

const box = () => screen.getByRole('combobox', { name: 'Outlet' });

describe('OutletSearchSelect', () => {
  it('opens on focus with the first page of allowed outlets; combobox / listbox wiring is accessible', async () => {
    const search = vi.fn(async () => ok([row({}), row({ id: 'o2', outletCode: null, noIdYet: true, name: 'Ravi Kirana', mapped: 'UNMAPPED' })]));
    render(<Harness search={search} />);
    expect(box()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.focus(box());
    const list = await screen.findByRole('listbox');
    expect(box()).toHaveAttribute('aria-expanded', 'true');
    expect(box().getAttribute('aria-controls')).toBe(list.id);
    expect(search).toHaveBeenCalledWith('c1', '', expect.objectContaining({ limit: 20 }));
    await screen.findByText('Sharma Stores');
    const opts = screen.getAllByRole('option');
    expect(opts).toHaveLength(3); // 2 outlets + "Not in the list"
    expect(opts[1]).toHaveTextContent('— (new, no ID yet)');
    expect(opts[1]).toHaveTextContent('Open to all');
    expect(opts[2]).toHaveTextContent(/Not in the list — add a new outlet/);
  });

  it('typing searches the server (debounced) with the typed text; "type more" note when there are more', async () => {
    const search = vi.fn(async (_c: string, q: string) => (q ? ok([row({ name: 'Sharma Stores' })], true, q) : ok([])));
    render(<Harness search={search} />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: 'shar' } });
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('c1', 'shar', expect.anything()));
    expect(await screen.findByTestId('outlet-search-status')).toHaveTextContent(/type more to narrow/);
  });

  it('latest request wins: a slower answer to an older search is dropped', async () => {
    let resolveOld!: (r: R) => void;
    const search = vi.fn((_c: string, q: string, _opts?: { signal?: AbortSignal }) => {
      if (q === 'sh') return new Promise<R>((res) => (resolveOld = res));
      if (q === 'shar') return Promise.resolve(ok([row({ id: 'new', name: 'Newest answer' })], false, q));
      return Promise.resolve(ok([]));
    });
    render(<Harness search={search} />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: 'sh' } });
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('c1', 'sh', expect.anything()));
    fireEvent.change(box(), { target: { value: 'shar' } });
    await screen.findByText('Newest answer');
    // The superseded request was aborted …
    const oldSignal = search.mock.calls.find((c) => c[1] === 'sh')?.[2]?.signal;
    if (oldSignal) expect(oldSignal.aborted).toBe(true);
    // … and its late answer never replaces the newer one.
    await act(async () => resolveOld(ok([row({ id: 'old', name: 'Stale answer' })], false, 'sh')));
    expect(screen.queryByText('Stale answer')).toBeNull();
    expect(screen.getByText('Newest answer')).toBeInTheDocument();
  });

  it('keyboard: ↓ moves the active option (aria-activedescendant), Enter picks it, then "Change" clears', async () => {
    const onChange = vi.fn();
    const search = vi.fn(async () => ok([row({}), row({ id: 'o2', name: 'Second' })]));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    await screen.findByText('Second');
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    const opts = screen.getAllByRole('option');
    expect(box().getAttribute('aria-activedescendant')).toBe(opts[1].id);
    expect(opts[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'existing', outlet: expect.objectContaining({ id: 'o2' }) });
    expect(screen.getByTestId('outlet-chosen')).toHaveTextContent('Second');
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(box()).toBeInTheDocument();
  });

  it('Escape closes the list', async () => {
    const search = vi.fn(async () => ok([row({})]));
    render(<Harness search={search} />);
    fireEvent.focus(box());
    await screen.findByRole('listbox');
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box()).toHaveAttribute('aria-expanded', 'false');
  });

  it('a failed search is shown loudly (the "add new" entry stays available)', async () => {
    const search = vi.fn(async () => ({ ok: false as const, message: 'Too many requests' }));
    render(<Harness search={search} />);
    fireEvent.focus(box());
    expect(await screen.findByRole('alert')).toHaveTextContent(/Too many requests/);
    expect(screen.getByTestId('outlet-option-new')).toBeInTheDocument();
  });

  it('"Not in the list": name + beat name only (ID stays blank), both required; the typed name pre-fills', async () => {
    const onChange = vi.fn();
    const search = vi.fn(async () => ok([]));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: 'Ravi Kirana' } });
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('c1', 'Ravi Kirana', expect.anything()));
    fireEvent.click(await screen.findByTestId('outlet-option-new'));
    const form = screen.getByTestId('outlet-new-form');
    expect(form).toHaveTextContent(/outlet ID stays blank/);
    expect(screen.queryByLabelText(/outlet id/i)).toBeNull();
    expect(screen.getByLabelText('Outlet name')).toHaveValue('Ravi Kirana');
    fireEvent.click(screen.getByRole('button', { name: 'Use this new outlet' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter the beat name.');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Beat name'), { target: { value: '  Andheri   Mon ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use this new outlet' }));
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'new', name: 'Ravi Kirana', beatName: 'Andheri Mon' });
    expect(screen.getByTestId('outlet-chosen')).toHaveTextContent(/New outlet · Beat Andheri Mon · — \(new, no ID yet\)/);
  });

  it('an ID-looking search text does not pre-fill the new outlet name', async () => {
    const search = vi.fn(async () => ok([]));
    render(<Harness search={search} />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: '100234' } });
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('c1', '100234', expect.anything()));
    fireEvent.click(await screen.findByTestId('outlet-option-new'));
    expect(screen.getByLabelText('Outlet name')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Back to search' }));
    expect(box()).toBeInTheDocument();
  });
  it('empty search with more outlets than shown: a visible "more exist" note (audit 2026-12-08)', async () => {
    const search = vi.fn(async () => ok([row({})], true, ''));
    render(<Harness search={search} />);
    fireEvent.focus(box());
    await waitFor(() =>
      expect(screen.getByTestId('outlet-search-status')).toHaveTextContent('Showing the first 1 of your outlets — more exist: type a name or ID to find the others.'),
    );
  });
  it('new-outlet copy: an ISR is told it is mapped to them; a manager that it is left open to the whole team', async () => {
    const search = vi.fn(async () => ok([]));
    const { unmount } = render(<Harness search={search} isr />);
    fireEvent.focus(box());
    fireEvent.click(await screen.findByTestId('outlet-option-new'));
    expect(screen.getByTestId('outlet-new-form')).toHaveTextContent('The outlet is mapped to you');
    unmount();
    render(<Harness search={search} />);
    fireEvent.focus(box());
    fireEvent.click(await screen.findByTestId('outlet-option-new'));
    expect(screen.getByTestId('outlet-new-form')).toHaveTextContent('It is left open to your whole team');
    expect(screen.getByTestId('outlet-new-form')).not.toHaveTextContent('mapped to you');
  });
});
