/// <reference types="vitest/globals" />
/**
 * Outlet combobox for the ONE-screen Redeem (owner 2026-12-09): live server search once something is typed,
 * latest-request-wins, "Name · ID · Beat" rows, an exact name match first, accessible combobox + keyboard, a picked
 * outlet shows its beat read-only, and the last option "Not in the list — add “<typed>”".
 * Run: npx vitest run src/app/scratch/_components/__tests__/outlet-search-select.test.tsx
 */
import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import {
  HEADER_GAP_PX,
  OutletSearchSelect,
  looksLikeOutletId,
  outletLine,
  scrollBelowStickyHeader,
  stickyHeaderBottom,
  type OutletSearchSelection,
} from '../outlet-search-select';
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

function Harness({
  search,
  onChange,
  mapping = true,
  error,
}: {
  search: ReturnType<typeof vi.fn>;
  onChange?: (v: OutletSearchSelection | null) => void;
  mapping?: boolean;
  error?: string;
}) {
  const [v, setV] = useState<OutletSearchSelection | null>(null);
  return (
    <OutletSearchSelect
      campaignId="c1"
      value={v}
      mapping={mapping}
      debounceMs={5}
      error={error}
      search={search as never}
      onChange={(x) => {
        setV(x);
        onChange?.(x);
      }}
    />
  );
}

const box = () => screen.getByRole('combobox', { name: 'Outlet' });
const typeIn = (v: string) => fireEvent.change(box(), { target: { value: v } });

describe('OutletSearchSelect', () => {
  it('nothing is searched until something is typed; then "Name · ID · Beat" rows + the "add" option last; aria wiring', async () => {
    const search = vi.fn(async (_c: string, q: string) =>
      ok([row({}), row({ id: 'o2', outletCode: null, noIdYet: true, name: 'Ravi Kirana', mapped: 'UNMAPPED' })], false, q),
    );
    render(<Harness search={search} />);
    fireEvent.focus(box());
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(search).not.toHaveBeenCalled();
    expect(box()).toHaveAttribute('aria-expanded', 'false');
    typeIn('ra');
    const list = await screen.findByRole('listbox');
    expect(box()).toHaveAttribute('aria-expanded', 'true');
    expect(box().getAttribute('aria-controls')).toBe(list.id);
    await waitFor(() => expect(search).toHaveBeenCalledWith('c1', 'ra', expect.objectContaining({ limit: 20 })));
    await screen.findByText('Sharma Stores');
    const opts = screen.getAllByRole('option');
    expect(opts).toHaveLength(3);
    expect(opts[0]).toHaveTextContent('Sharma Stores · A100 · Beat Andheri Mon');
    expect(opts[1]).toHaveTextContent('Ravi Kirana (new outlet, no ID yet) · Beat Andheri Mon');
    expect(opts[1]).not.toHaveTextContent('— (new, no ID yet)');
    expect(opts[1]).toHaveTextContent('Open to all');
    expect(opts[2]).toHaveTextContent('Not in the list — add “ra”');
  });

  it('an exact name match is listed first', async () => {
    const search = vi.fn(async (_c: string, q: string) =>
      ok([row({ id: 'a', name: 'Sharma Stores Two' }), row({ id: 'b', name: 'Sharma Stores', exactNameMatch: true })], false, q),
    );
    render(<Harness search={search} />);
    fireEvent.focus(box());
    typeIn('Sharma Stores');
    await screen.findByText('Sharma Stores Two');
    const opts = screen.getAllByRole('option');
    expect(opts[0]).toHaveTextContent(/^Sharma Stores · /);
    expect(opts[0]).toHaveTextContent('Same name');
    expect(opts[1]).toHaveTextContent('Sharma Stores Two');
  });

  it('an older, slower answer never overwrites the newer one (latest request wins)', async () => {
    let releaseOld!: (v: R) => void;
    const search = vi.fn((_c: string, q: string) =>
      q === 'sh' ? new Promise<R>((r) => (releaseOld = r)) : Promise.resolve(ok([row({ id: 'new', name: 'Shree Ganesh' })], false, q)),
    );
    render(<Harness search={search} />);
    fireEvent.focus(box());
    typeIn('sh');
    await waitFor(() => expect(search).toHaveBeenCalledWith('c1', 'sh', expect.anything()));
    typeIn('shree');
    await screen.findByText('Shree Ganesh');
    await act(async () => releaseOld(ok([row({ id: 'old', name: 'Old Answer' })], false, 'sh')));
    expect(screen.queryByText('Old Answer')).toBeNull();
    expect(screen.getByText('Shree Ganesh')).toBeTruthy();
  });

  it('keyboard: ↓ / ↑ move the active option, Enter picks it; Escape closes; a pick shows the beat read-only', async () => {
    const onChange = vi.fn();
    const search = vi.fn(async (_c: string, q: string) => ok([row({ mobileHint: '98xxxxxx10' }), row({ id: 'o2', name: 'Ravi Kirana', beatName: 'Tue' })], false, q));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    typeIn('r');
    await screen.findByText('Ravi Kirana');
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'ArrowUp' });
    const first = screen.getAllByRole('option')[0];
    expect(box()).toHaveAttribute('aria-activedescendant', first.id);
    expect(first).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(box(), { key: 'ArrowDown' }); // re-opens
    await screen.findByRole('listbox');
    fireEvent.keyDown(box(), { key: 'End' });
    fireEvent.keyDown(box(), { key: 'Home' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ kind: 'existing', outlet: expect.objectContaining({ id: 'o1' }) });
    const chosen = await screen.findByTestId('outlet-chosen');
    expect(chosen).toHaveTextContent('Sharma Stores');
    expect(screen.getByTestId('outlet-chosen-beat')).toHaveTextContent('Beat: Andheri Mon');
    // the registered mobile is shown once, in full, by the page's lookup summary — not here (audit m4)
    expect(screen.queryByText(/98xxxxxx10/)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull(); // the beat is not editable — only "Change outlet"
    expect(screen.getByRole('group', { name: 'Outlet' })).toBe(chosen); // programmatic label (m11)
  });

  it('"Change outlet" keeps the current outlet until ANOTHER is picked; "Keep …" and Escape go back to it (m8)', async () => {
    const onChange = vi.fn();
    const search = vi.fn(async (_c: string, q: string) => ok([row({}), row({ id: 'o2', name: 'Ravi Kirana' })], false, q));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    typeIn('r');
    fireEvent.click(await screen.findByText('Sharma Stores'));
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Change outlet' }));
    expect(await screen.findByRole('combobox', { name: 'Outlet' })).toHaveValue('r'); // the typed text is kept
    expect(onChange).toHaveBeenCalledTimes(1); // nothing dropped yet
    fireEvent.click(screen.getByRole('button', { name: 'Keep Sharma Stores' }));
    expect(await screen.findByTestId('outlet-chosen')).toHaveTextContent('Sharma Stores');
    // Escape (list closed) also goes back
    fireEvent.click(screen.getByRole('button', { name: 'Change outlet' }));
    const b = await screen.findByRole('combobox', { name: 'Outlet' });
    fireEvent.keyDown(b, { key: 'Escape' }); // closes the open list
    fireEvent.keyDown(b, { key: 'Escape' }); // back to the chosen outlet
    expect(await screen.findByTestId('outlet-chosen')).toHaveTextContent('Sharma Stores');
    expect(onChange).toHaveBeenCalledTimes(1);
    // picking another one replaces it
    fireEvent.click(screen.getByRole('button', { name: 'Change outlet' }));
    await screen.findByRole('combobox', { name: 'Outlet' });
    fireEvent.click(await screen.findByText('Ravi Kirana'));
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'existing', outlet: expect.objectContaining({ id: 'o2' }) });
  });

  it('Enter (the phone "Search" key) picks the first option when none is highlighted', async () => {
    const onChange = vi.fn();
    const search = vi.fn(async (_c: string, q: string) => ok([row({ id: 'first' }), row({ id: 'second', name: 'Other' })], false, q));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    typeIn('s');
    await screen.findByText('Other');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ kind: 'existing', outlet: expect.objectContaining({ id: 'first' }) });
  });

  it('"Not in the list — add “<typed>”" hands the typed text to the parent (also by keyboard: End + Enter)', async () => {
    const onChange = vi.fn();
    const search = vi.fn(async (_c: string, q: string) => ok([], false, q));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    typeIn('  Gupta General  ');
    expect(await screen.findByText('No outlets match "Gupta General".')).toBeTruthy();
    expect(screen.getByTestId('outlet-option-new')).toHaveTextContent('Not in the list — add “Gupta General”');
    fireEvent.keyDown(box(), { key: 'End' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ kind: 'new', typed: 'Gupta General' });
    expect(await screen.findByTestId('outlet-chosen')).toHaveTextContent('New outlet — not in the list');
    expect(screen.getByTestId('outlet-chosen')).toHaveTextContent('Fill its name and beat below');
  });

  it('switch OFF: rows have no mapping tag; the "new" copy asks for the outlet ID', async () => {
    const onChange = vi.fn();
    const search = vi.fn(async (_c: string, q: string) => ok([row({ mapped: null, tag: null })], false, q));
    render(<Harness search={search} onChange={onChange} mapping={false} />);
    fireEvent.focus(box());
    typeIn('A1');
    await screen.findByText('Sharma Stores');
    expect(screen.getAllByRole('option')[0]).not.toHaveTextContent(/Your outlet|Open to all|Your team/);
    expect(screen.getByTestId('outlet-option-new')).toHaveTextContent(/^Not in the list — add a new outlet$/); // M3
    fireEvent.click(screen.getByTestId('outlet-option-new'));
    expect(onChange).toHaveBeenCalledWith({ kind: 'new', typed: 'A1' });
    expect(await screen.findByTestId('outlet-chosen')).toHaveTextContent('Fill its outlet ID below');
  });

  it('an error is linked to the box with aria-describedby and marks it invalid', () => {
    render(<Harness search={vi.fn(async () => ok([]))} error="Pick the outlet from the list." />);
    const err = screen.getByTestId('outlet-error');
    expect(err).toHaveTextContent('Pick the outlet from the list.');
    expect(box().getAttribute('aria-describedby')).toContain(err.id);
    expect(box()).toHaveAttribute('aria-invalid', 'true');
  });

  it('offline: the failure says so with Retry; the "add" option is disabled until a search answers; Retry recovers', async () => {
    const onChange = vi.fn();
    const search = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: "Couldn't reach the server. Check your connection and try again." })
      .mockResolvedValue(ok([], false, 'x'));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    typeIn('x');
    expect(await screen.findByTestId('outlet-search-error')).toHaveTextContent("Couldn't search the outlets: Couldn't reach the server");
    const add = screen.getByTestId('outlet-option-new');
    expect(add).toHaveAttribute('aria-disabled', 'true');
    expect(add).toHaveTextContent('Search failed — try again');
    fireEvent.click(add);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('outlet-option-new')).not.toHaveAttribute('aria-disabled'));
    expect(screen.queryByTestId('outlet-search-error')).toBeNull();
    fireEvent.click(screen.getByTestId('outlet-option-new'));
    expect(onChange).toHaveBeenCalledWith({ kind: 'new', typed: 'x' });
  });

  it('HTTP 429 on the search: plain words that match the Retry button', async () => {
    const search = vi.fn(async () => ({ ok: false, status: 429, message: 'Too Many Requests' }) as R);
    render(<Harness search={search} />);
    fireEvent.focus(box());
    typeIn('x');
    expect(await screen.findByTestId('outlet-search-error')).toHaveTextContent('Too many searches — wait a minute, then press Retry.');
  });

  it('the "add" option says "Searching…" and does nothing until the search for the CURRENT text answered (M4)', async () => {
    const onChange = vi.fn();
    let release!: (v: R) => void;
    const search = vi.fn((_c: string, q: string) => new Promise<R>((r) => (release = (v) => r(v ?? ok([], false, q)))));
    render(<Harness search={search} onChange={onChange} />);
    fireEvent.focus(box());
    typeIn('gupta');
    const add = await screen.findByTestId('outlet-option-new');
    expect(add).toHaveTextContent('Searching…');
    expect(add).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(add);
    fireEvent.keyDown(box(), { key: 'End' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(search).toHaveBeenCalled());
    await act(async () => release(ok([], false, 'gupta')));
    await waitFor(() => expect(screen.getByTestId('outlet-option-new')).toHaveTextContent('Not in the list — add “gupta”'));
    typeIn('gupta g'); // new text → disabled again until its own answer
    expect(screen.getByTestId('outlet-option-new')).toHaveAttribute('aria-disabled', 'true');
  });

  it('switch ON + an ID-looking text: "Not in your list — add a new outlet (ID added later by head office)" (m14)', async () => {
    const search = vi.fn(async (_c: string, q: string) => ok([], false, q));
    render(<Harness search={search} />);
    fireEvent.focus(box());
    typeIn('123456');
    await waitFor(() =>
      expect(screen.getByTestId('outlet-option-new')).toHaveTextContent('Not in your list — add a new outlet (ID added later by head office)'),
    );
  });

  it('the status line sits in an always-mounted polite live region (empty, then filled)', async () => {
    const search = vi.fn(async (_c: string, q: string) => ok([row({})], false, q));
    render(<Harness search={search} />);
    const status = screen.getByTestId('outlet-search-status');
    expect(status.textContent).toBe('');
    expect(status.parentElement).toHaveAttribute('aria-live', 'polite');
    fireEvent.focus(box());
    typeIn('s');
    await waitFor(() => expect(screen.getByTestId('outlet-search-status')).toHaveTextContent('1 outlet'));
    expect(screen.getByTestId('outlet-search-status')).toBe(status); // same node — not re-mounted
  });

  it('looksLikeOutletId: digits or one word with a digit — not a shop name', () => {
    expect(looksLikeOutletId('123456')).toBe(true);
    expect(looksLikeOutletId('A100')).toBe(true);
    expect(looksLikeOutletId('PL-2231')).toBe(true);
    expect(looksLikeOutletId('Gupta General')).toBe(false);
    expect(looksLikeOutletId('Gupta')).toBe(false);
    expect(looksLikeOutletId('Shop 24')).toBe(false);
    expect(looksLikeOutletId('')).toBe(false);
  });

  it('outletLine reads "Name · ID · Beat" (no ID yet: "Name (new outlet, no ID yet) · Beat")', () => {
    expect(outletLine({ name: 'A', outletCode: '12', beatName: 'B' })).toBe('A · 12 · Beat B');
    expect(outletLine({ name: 'Ravi', outletCode: null, beatName: 'Mon' })).toBe('Ravi (new outlet, no ID yet) · Beat Mon');
    expect(outletLine({ name: null, outletCode: null, beatName: null })).toBe('Outlet (new outlet, no ID yet)');
  });

  it('a picked outlet with no ID yet reads "New outlet — ID to be added by head office" (and a coded one "ID A100")', async () => {
    const search = vi.fn(async (_c: string, q: string) =>
      ok([row({}), row({ id: 'o2', outletCode: null, noIdYet: true, name: 'Ravi Kirana', mapped: 'UNMAPPED' })], false, q),
    );
    render(<Harness search={search} />);
    fireEvent.focus(box());
    typeIn('ra');
    fireEvent.click(await screen.findByText('Ravi Kirana'));
    expect(await screen.findByTestId('outlet-chosen-id')).toHaveTextContent('New outlet — ID to be added by head office · Open to all');
    expect(screen.getByTestId('outlet-chosen')).not.toHaveTextContent('no ID yet)');
    fireEvent.click(screen.getByRole('button', { name: 'Change outlet' }));
    fireEvent.click(await screen.findByText('Sharma Stores'));
    expect(await screen.findByTestId('outlet-chosen-id')).toHaveTextContent('ID A100 · Your outlet');
  });

  describe('focus scroll clears the sticky scratch header (phone keyboard)', () => {
    afterEach(() => {
      document.querySelectorAll('[data-scratch-header]').forEach((h) => h.remove());
    });

    const mountHeader = (bottom: number) => {
      const h = document.createElement('header');
      h.setAttribute('data-scratch-header', '');
      h.getBoundingClientRect = () => ({ top: 0, bottom, height: bottom, left: 0, right: 375, width: 375, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      document.body.prepend(h);
    };

    it('stickyHeaderBottom: the header\'s real bottom edge, 0 when there is none', () => {
      expect(stickyHeaderBottom()).toBe(0);
      mountHeader(112.4);
      expect(stickyHeaderBottom()).toBe(113);
    });

    it('focusing the box sets scroll-margin-top = header height + gap, then scrolls it to the top', () => {
      mountHeader(120);
      let marginAtScroll = '';
      const scrollIntoView = vi.fn(function (this: HTMLElement) {
        marginAtScroll = this.style.scrollMarginTop;
      });
      const proto = HTMLElement.prototype as unknown as { scrollIntoView?: unknown };
      const had = proto.scrollIntoView;
      proto.scrollIntoView = scrollIntoView;
      try {
        render(<Harness search={vi.fn(async () => ok([]))} />);
        fireEvent.focus(box());
        expect(box().style.scrollMarginTop).toBe(`${120 + HEADER_GAP_PX}px`);
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
        // the margin is in place BEFORE the scroll is asked for
        expect(marginAtScroll).toBe(`${120 + HEADER_GAP_PX}px`);
      } finally {
        proto.scrollIntoView = had;
      }
    });

    it('the header height is measured at focus time (it grows when the campaign switch wraps)', () => {
      mountHeader(60);
      const el = document.createElement('input');
      el.scrollIntoView = vi.fn();
      scrollBelowStickyHeader(el, document);
      expect(el.style.scrollMarginTop).toBe(`${60 + HEADER_GAP_PX}px`);
      document.querySelector('[data-scratch-header]')!.remove();
      mountHeader(140);
      scrollBelowStickyHeader(el, document);
      expect(el.style.scrollMarginTop).toBe(`${140 + HEADER_GAP_PX}px`);
    });

    it('no header on the page: only the small gap', () => {
      const el = document.createElement('input');
      el.scrollIntoView = vi.fn();
      scrollBelowStickyHeader(el, document);
      expect(el.style.scrollMarginTop).toBe(`${HEADER_GAP_PX}px`);
      expect(el.scrollIntoView).toHaveBeenCalled();
    });
  });
});
