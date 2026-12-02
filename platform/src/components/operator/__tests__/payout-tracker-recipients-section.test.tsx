/**
 * Gifsy console → client page → "Daily payout-tracker email" (To / CC editor with review + confirm).
 * Run: npx vitest run src/components/operator/__tests__/payout-tracker-recipients-section.test.tsx
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const getMock = vi.fn();
const putMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  api: { get: (...a: any[]) => getMock(...a), put: (...a: any[]) => putMock(...a) },
}));

import { PayoutTrackerRecipientsSection } from '../payout-tracker-recipients-section';

const GET_URL = '/api/gifsy/clients/bajaj/payout-tracker';
const PUT_URL = '/api/gifsy/clients/bajaj/payout-tracker/recipients';
const loadedAt = () => new Date(Date.now() - 3_600_000).toISOString();

function view(over: Record<string, unknown> = {}) {
  return {
    slug: 'bajaj', configured: true, enabled: true,
    recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com'],
    sendTimeIst: '10:00', days: [1, 2, 3, 4, 5, 6], sendOnHolidays: true,
    parseError: null, updatedAt: loadedAt(), canEdit: true, maxTotalRecipients: 1000, lastChange: null,
    ...over,
  };
}
const ok = (data: unknown) => ({ success: true, data });

const paste = (list: 'To' | 'CC', text: string) => {
  fireEvent.change(screen.getByLabelText(`Add to ${list} — paste or type addresses`), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: `Add to ${list}` }));
};

beforeEach(() => { getMock.mockReset(); putMock.mockReset(); });

describe('PayoutTrackerRecipientsSection', () => {
  it('shows the header, read-only schedule copy and both lists', async () => {
    const recipients = Array.from({ length: 300 }, (_, i) => `t${i}@bajaj.com`);
    const cc = Array.from({ length: 78 }, (_, i) => `c${i}@bajaj.com`);
    getMock.mockResolvedValue(ok(view({ recipients, cc })));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    expect(await screen.findByTestId('tracker-summary')).toHaveTextContent('On · 10:00 IST · Mon–Sat · 378 recipients');
    expect(getMock).toHaveBeenCalledWith(GET_URL);
    expect(screen.getByTestId('tracker-info')).toHaveTextContent('Changes apply from the next scheduled send');
    expect(screen.getByTestId('tracker-info')).toHaveTextContent('set by the Gifsy tech team');
    expect(screen.getByTestId('tracker-to-count')).toHaveTextContent('300 addresses');
    expect(screen.getByTestId('tracker-cc-count')).toHaveTextContent('78 addresses');
    expect(screen.getByRole('button', { name: /Review changes/ })).toBeDisabled();
  });

  it('loading state, then a load error with Retry', async () => {
    let resolve!: (v: unknown) => void;
    getMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    expect(screen.getByText(/Loading the daily email settings/)).toBeInTheDocument();
    resolve({ success: false, error: 'Forbidden: missing permission tenancy:read', status: 403 });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the daily email settings: Forbidden');
    getMock.mockResolvedValueOnce(ok(view()));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('tracker-summary')).toBeInTheDocument();
  });

  it('not set up: says so plainly and offers no editor', async () => {
    getMock.mockResolvedValue(ok(view({ configured: false, enabled: false, recipients: [], cc: [], updatedAt: null })));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    expect(await screen.findByTestId('tracker-summary')).toHaveTextContent('Not set up for this client');
    expect(screen.getByTestId('tracker-not-set-up')).toHaveTextContent("The daily email isn't set up for this client — ask the Gifsy tech team");
    expect(screen.queryByRole('button', { name: /Review changes/ })).toBeNull();
    expect(screen.queryByLabelText(/Add to To/)).toBeNull();
  });

  it('Outlook paste (wrapped name) → added, 1 already present skipped, invalid listed; review counts; confirm saves', async () => {
    const loaded = view();
    getMock.mockResolvedValue(ok(loaded));
    const onDirty = vi.fn();
    render(<PayoutTrackerRecipientsSection slug="bajaj" onDirtyChange={onDirty} />);
    await screen.findByTestId('tracker-summary');

    paste('To', 'Isha \nArora <Isha.arora@bajajconsumer.com>; Old One <A@bajaj.com>; broken-entry; Ravi <ravi@bajajconsumer.com>');
    const note = screen.getByTestId('tracker-add-note-to');
    expect(note).toHaveTextContent('Added 2 addresses to To (not saved yet).');
    expect(note).toHaveTextContent('1 already on the list — skipped.');
    expect(screen.getByTestId('tracker-add-invalid-list-to')).toHaveTextContent('broken-entry');
    expect(screen.getByTestId('tracker-to-count')).toHaveTextContent('4 addresses');
    expect(onDirty).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: 'Remove c@bajaj.com from CC' }));

    fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
    const panel = screen.getByTestId('tracker-review-panel');
    expect(within(panel).getByRole('heading', { name: 'Review before saving' })).toHaveFocus();
    expect(screen.getByTestId('tracker-review-totals')).toHaveTextContent('2 addresses will be ADDED and 1 address REMOVED.');
    expect(screen.getByTestId('tracker-review-added-list-to')).toHaveTextContent('isha.arora@bajajconsumer.com');
    expect(screen.getByTestId('tracker-review-added-list-to')).toHaveTextContent('ravi@bajajconsumer.com');
    expect(screen.getByTestId('tracker-review-removed-list-cc')).toHaveTextContent('c@bajaj.com');
    expect(screen.getByTestId('tracker-review-skipped')).toHaveTextContent('1 already on the list — skipped.');
    expect(screen.getByTestId('tracker-review-invalid-list')).toHaveTextContent('broken-entry');
    expect(putMock).not.toHaveBeenCalled(); // reviewing never saves

    const savedView = view({
      recipients: ['a@bajaj.com', 'b@bajaj.com', 'isha.arora@bajajconsumer.com', 'ravi@bajajconsumer.com'], cc: [],
      updatedAt: new Date().toISOString(), lastChange: { byName: 'Owner', at: new Date().toISOString() },
    });
    putMock.mockResolvedValue(ok({
      ...savedView, changed: true, added: { to: ['isha.arora@bajajconsumer.com', 'ravi@bajajconsumer.com'], cc: [] },
      removed: { to: [], cc: ['c@bajaj.com'] }, duplicatesRemoved: [], ccAlsoInTo: [],
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await waitFor(() => expect(putMock).toHaveBeenCalledWith(PUT_URL, {
      recipients: ['a@bajaj.com', 'b@bajaj.com', 'isha.arora@bajajconsumer.com', 'ravi@bajajconsumer.com'],
      cc: [],
      expectedUpdatedAt: loaded.updatedAt,
    }));
    const saved = await screen.findByTestId('tracker-saved');
    expect(saved).toHaveTextContent('Saved — 2 addresses added, 1 address removed. Changes apply from the next scheduled send.');
    expect(saved).toHaveFocus();
    expect(screen.getByTestId('tracker-last-change')).toHaveTextContent('Recipients last changed by Owner');
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it('CC paste of an address already in To is skipped and named; moving from CC to To is reported', async () => {
    getMock.mockResolvedValue(ok(view()));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    await screen.findByTestId('tracker-summary');
    paste('CC', 'a@bajaj.com, new@bajaj.com');
    expect(screen.getByTestId('tracker-add-note-cc')).toHaveTextContent('1 already in To — skipped');
    paste('To', 'c@bajaj.com');
    expect(screen.getByTestId('tracker-add-note-to')).toHaveTextContent('1 moved from CC to To.');
    expect(screen.getByRole('button', { name: 'Remove c@bajaj.com from To' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove c@bajaj.com from CC' })).toBeNull();
  });

  it('search filters the list; remove keeps focus in the list', async () => {
    getMock.mockResolvedValue(ok(view({ recipients: ['anil@bajaj.com', 'bina@bajaj.com', 'anand@bajaj.com'] })));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    await screen.findByTestId('tracker-summary');
    fireEvent.change(screen.getByLabelText('Search To addresses'), { target: { value: 'AN' } });
    const list = screen.getByTestId('tracker-to-list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByTestId('tracker-to-search-count')).toHaveTextContent('2 of 3 match');
    fireEvent.click(screen.getByRole('button', { name: 'Remove anil@bajaj.com from To' }));
    expect(screen.getByRole('button', { name: 'Remove anand@bajaj.com from To' })).toHaveFocus();
    expect(screen.getByTestId('tracker-to-count')).toHaveTextContent('2 addresses');
  });

  it('removing every To address blocks saving with the reason', async () => {
    getMock.mockResolvedValue(ok(view({ recipients: ['a@bajaj.com'] })));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    await screen.findByTestId('tracker-summary');
    fireEvent.click(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' }));
    expect(screen.getByTestId('tracker-to-empty')).toHaveTextContent('at least one is needed');
    fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
    expect(screen.getByTestId('tracker-review-blockers')).toHaveTextContent('Add at least one address to To.');
    expect(screen.getByRole('button', { name: 'Confirm and save' })).toBeDisabled();
  });

  it('a stored invalid address is flagged and must be removed before saving; parseError shown', async () => {
    getMock.mockResolvedValue(ok(view({ recipients: ['a@bajaj.com', 'broken'], parseError: 'Invalid payoutTracker setting: recipients: "broken" is not a valid email address' })));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    expect(await screen.findByTestId('tracker-parse-error')).toHaveTextContent('the email will not go until it is fixed');
    paste('CC', 'x@bajaj.com');
    fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
    expect(screen.getByTestId('tracker-review-blockers')).toHaveTextContent('Remove the 1 address marked “not valid”.');
    fireEvent.click(screen.getByRole('button', { name: 'Back to editing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove broken from To' }));
    fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
    expect(screen.queryByTestId('tracker-review-blockers')).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm and save' })).toBeEnabled();
  });

  it('409 → "Someone changed this list — reload"; Reload re-fetches and drops the draft', async () => {
    getMock.mockResolvedValueOnce(ok(view()));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    await screen.findByTestId('tracker-summary');
    paste('To', 'new@bajaj.com');
    fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
    putMock.mockResolvedValue({ success: false, error: 'Someone changed this list — reload', status: 409 });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    const stale = await screen.findByTestId('tracker-stale');
    expect(stale).toHaveTextContent('Someone changed this list — reload');
    expect(stale).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Confirm and save' })).toBeDisabled();

    getMock.mockResolvedValueOnce(ok(view({ recipients: ['other@bajaj.com'], updatedAt: new Date().toISOString() })));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(await screen.findByRole('button', { name: 'Remove other@bajaj.com from To' })).toBeInTheDocument();
    expect(screen.queryByTestId('tracker-stale')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove new@bajaj.com from To' })).toBeNull();
  });

  it('a 400 from the server is shown in the review, nothing lost', async () => {
    getMock.mockResolvedValue(ok(view()));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    await screen.findByTestId('tracker-summary');
    paste('To', 'new@bajaj.com');
    fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
    putMock.mockResolvedValue({ success: false, error: 'Nothing was saved. 1 entry is not a valid email address — To: "x".', status: 400 });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    expect(await screen.findByTestId('tracker-save-error')).toHaveTextContent('Nothing was saved.');
    fireEvent.click(screen.getByRole('button', { name: 'Back to editing' }));
    expect(screen.getByRole('button', { name: 'Remove new@bajaj.com from To' })).toBeInTheDocument();
  });

  it('saving shows a busy state', async () => {
    getMock.mockResolvedValue(ok(view()));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    await screen.findByTestId('tracker-summary');
    paste('To', 'new@bajaj.com');
    fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
    putMock.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back to editing' })).toBeDisabled();
  });

  it('Discard changes restores the saved lists', async () => {
    getMock.mockResolvedValue(ok(view()));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    await screen.findByTestId('tracker-summary');
    fireEvent.click(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' })).toBeInTheDocument();
    expect(screen.getByText('No unsaved changes')).toBeInTheDocument();
  });

  it('read-only (no tenancy:write): lists + search, no add/remove/review', async () => {
    getMock.mockResolvedValue(ok(view({ canEdit: false })));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    expect(await screen.findByTestId('tracker-read-only')).toBeInTheDocument();
    expect(screen.getByText('a@bajaj.com')).toBeInTheDocument();
    expect(screen.getByLabelText('Search To addresses')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Review changes/ })).toBeNull();
  });
});
