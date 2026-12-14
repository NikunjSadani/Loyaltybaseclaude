/**
 * "Daily payout-tracker email" editor (Gifsy console + client admin Settings): To / CC with add / remove / bulk-remove,
 * review built from the current draft, confirm, 409 reload / re-apply.
 * Run: npx vitest run src/components/operator/__tests__/payout-tracker-recipients-section.test.tsx
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const getMock = vi.fn();
const putMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  api: { get: (...a: any[]) => getMock(...a), put: (...a: any[]) => putMock(...a) },
}));

import { PayoutTrackerRecipientsSection } from '../payout-tracker-recipients-section';

const GET_URL = '/api/gifsy/clients/bajaj/payout-tracker';
const PUT_URL = '/api/gifsy/clients/bajaj/payout-tracker/recipients';
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

function view(over: Record<string, unknown> = {}) {
  const updatedAt = isoAgo(3_600_000);
  return {
    slug: 'bajaj', configured: true, enabled: true,
    recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com'],
    sendTimeIst: '10:00', days: [1, 2, 3, 4, 5, 6], sendOnHolidays: true,
    parseError: null, problems: [], updatedAt, version: `${updatedAt}|abcdef0123456789`,
    canEdit: true, maxTotalRecipients: 1000, lastChange: null,
    ...over,
  };
}
const ok = (data: unknown) => ({ success: true, data });
const saveResult = (v: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ok({ ...v, changed: true, added: { to: [], cc: [] }, removed: { to: [], cc: [] }, duplicatesRemoved: [], ccAlsoInTo: [], ...extra });

const paste = (list: 'To' | 'CC', text: string) => {
  fireEvent.change(screen.getByLabelText(`Add to ${list} — paste or type addresses`), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: `Add to ${list}` }));
};
const pasteRemove = (list: 'To' | 'CC', text: string) => {
  fireEvent.change(screen.getByLabelText(`Remove these from ${list} — paste addresses`), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: `Remove these from ${list}` }));
};
const openReview = () => fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));

async function renderLoaded(v = view(), props: Record<string, unknown> = {}) {
  getMock.mockResolvedValue(ok(v));
  const utils = render(<PayoutTrackerRecipientsSection slug="bajaj" {...props} />);
  await screen.findByTestId('tracker-summary');
  return utils;
}

beforeEach(() => { getMock.mockReset(); putMock.mockReset(); });

describe('PayoutTrackerRecipientsSection — Gifsy console', () => {
  it('header, read-only schedule copy, both lists, the 1,000 cap in the status line', async () => {
    const recipients = Array.from({ length: 300 }, (_, i) => `t${i}@bajaj.com`);
    const cc = Array.from({ length: 78 }, (_, i) => `c${i}@bajaj.com`);
    await renderLoaded(view({ recipients, cc }));
    expect(getMock).toHaveBeenCalledWith(GET_URL);
    expect(screen.getByTestId('tracker-summary')).toHaveTextContent('On · 10:00 IST · Mon–Sat · 378 recipients');
    expect(screen.getByTestId('tracker-info')).toHaveTextContent('Changes apply from the next scheduled send');
    expect(screen.getByTestId('tracker-info')).toHaveTextContent('set by the Gifsy tech team');
    expect(screen.getByTestId('tracker-to-count')).toHaveTextContent('300 addresses');
    expect(screen.getByTestId('tracker-cc-count')).toHaveTextContent('78 addresses');
    expect(screen.getByTestId('tracker-status')).toHaveTextContent('No unsaved changes · 378 of 1,000 max recipients');
    expect(screen.getByRole('button', { name: /Review changes/ })).toBeDisabled();
  });

  it('loading, then a load error with Retry', async () => {
    let resolve!: (v: unknown) => void;
    getMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    render(<PayoutTrackerRecipientsSection slug="bajaj" />);
    expect(screen.getByText(/Loading the daily email settings/)).toBeInTheDocument();
    await act(async () => { resolve({ success: false, error: 'Forbidden', status: 403 }); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the daily email settings: Forbidden');
    getMock.mockResolvedValueOnce(ok(view()));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('tracker-summary')).toBeInTheDocument();
  });

  it('not set up: says so plainly and offers no editor', async () => {
    await renderLoaded(view({ configured: false, enabled: false, recipients: [], cc: [], updatedAt: null, version: null }));
    expect(screen.getByTestId('tracker-summary')).toHaveTextContent('Not set up for this client');
    expect(screen.getByTestId('tracker-not-set-up')).toHaveTextContent("The daily email isn't set up for this client — ask the Gifsy tech team");
    expect(screen.queryByRole('button', { name: /Review changes/ })).toBeNull();
  });

  it('Outlook paste (wrapped name) → added; already-present + invalid + names LISTED; review; confirm sends expectedVersion', async () => {
    const loaded = view();
    const onDirty = vi.fn();
    await renderLoaded(loaded, { onDirtyChange: onDirty });

    paste('To', 'Isha \nArora <Isha.arora@bajajconsumer.com>; Old One <A@bajaj.com>; broken@; Lonely Name; Ravi <ravi@bajajconsumer.com>');
    const note = screen.getByTestId('tracker-note-to');
    expect(note).toHaveTextContent('Added 2 addresses to To (not saved yet).');
    expect(screen.getByTestId('tracker-note-already-to')).toHaveTextContent('a@bajaj.com');
    expect(screen.getByTestId('tracker-note-invalid-list-to')).toHaveTextContent('broken@');
    expect(screen.getByTestId('tracker-note-names-to')).toHaveTextContent('Lonely Name');
    expect(screen.getByLabelText('Add to To — paste or type addresses')).toHaveFocus(); // focus back for the next paste
    expect(onDirty).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId('tracker-status')).toHaveTextContent('Unsaved: 2 to add, 0 to remove · 5 of 1,000 max recipients after saving');

    fireEvent.click(screen.getByRole('button', { name: 'Remove c@bajaj.com from CC' }));
    openReview();
    expect(within(screen.getByTestId('tracker-review-panel')).getByRole('heading', { name: 'Review before saving' })).toHaveFocus();
    expect(screen.getByTestId('tracker-review-totals')).toHaveTextContent('2 addresses will be ADDED, 1 address REMOVED.');
    expect(screen.getByTestId('tracker-review-added-to-list')).toHaveTextContent('isha.arora@bajajconsumer.com');
    expect(screen.getByTestId('tracker-review-removed-cc-list')).toHaveTextContent('c@bajaj.com');
    expect(screen.getByTestId('tracker-review-skipped-list')).toHaveTextContent('a@bajaj.com');
    expect(screen.getByTestId('tracker-review-invalid-list')).toHaveTextContent('broken@');
    expect(screen.getByTestId('tracker-review-names-list')).toHaveTextContent('Lonely Name');
    expect(putMock).not.toHaveBeenCalled();

    const after = view({ recipients: ['a@bajaj.com', 'b@bajaj.com', 'isha.arora@bajajconsumer.com', 'ravi@bajajconsumer.com'], cc: [], lastChange: { byName: 'Owner', at: new Date().toISOString() } });
    putMock.mockResolvedValue(saveResult(after, { added: { to: ['isha.arora@bajajconsumer.com', 'ravi@bajajconsumer.com'], cc: [] }, removed: { to: [], cc: ['c@bajaj.com'] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await waitFor(() => expect(putMock).toHaveBeenCalledWith(PUT_URL, {
      recipients: ['a@bajaj.com', 'b@bajaj.com', 'isha.arora@bajajconsumer.com', 'ravi@bajajconsumer.com'], cc: [], expectedVersion: loaded.version,
    }));
    const saved = await screen.findByTestId('tracker-saved');
    expect(saved).toHaveTextContent('Saved — 2 addresses added, 1 address removed. Changes apply from the next scheduled send.');
    expect(saved).toHaveFocus();
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it('long skip lists collapse behind "Show all N"', async () => {
    const existing = Array.from({ length: 30 }, (_, i) => `u${i}@bajaj.com`);
    await renderLoaded(view({ recipients: existing }));
    paste('To', [...existing, 'new@bajaj.com'].join('; '));
    expect(screen.getByText('Show all 30')).toBeInTheDocument();
  });

  it('bulk remove: matched removed; "not on this list" LISTED (incl. which are on the other list); review + confirm', async () => {
    await renderLoaded(view({ recipients: ['a@bajaj.com', 'b@bajaj.com', 'x@bajaj.com'] }));
    pasteRemove('To', 'A <a@bajaj.com>; x@bajaj.com; c@bajaj.com; zz@bajaj.com');
    expect(screen.getByTestId('tracker-note-to')).toHaveTextContent('Removed 2 addresses from To (not saved yet).');
    expect(screen.getByTestId('tracker-note-to')).toHaveTextContent('2 not on this list — nothing to remove (1 of them are in CC)');
    const notOn = screen.getByTestId('tracker-note-not-on-list-to');
    expect(notOn).toHaveTextContent('c@bajaj.com');
    expect(notOn).toHaveTextContent('zz@bajaj.com');
    expect(screen.getByTestId('tracker-to-count')).toHaveTextContent('1 address');
    openReview();
    expect(screen.getByTestId('tracker-review-removed-to-list')).toHaveTextContent('a@bajaj.com');
    expect(screen.getByTestId('tracker-review-removed-to-list')).toHaveTextContent('x@bajaj.com');
    expect(screen.getByTestId('tracker-review-not-on-list-list')).toHaveTextContent('zz@bajaj.com');
    putMock.mockResolvedValue(saveResult(view({ recipients: ['b@bajaj.com'] })));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await waitFor(() => expect(putMock).toHaveBeenCalledWith(PUT_URL, expect.objectContaining({ recipients: ['b@bajaj.com'], cc: ['c@bajaj.com'] })));
  });

  it('moves are shown as moves; review notes follow the CURRENT draft; order-only change is "No changes"', async () => {
    await renderLoaded();
    paste('To', 'c@bajaj.com'); // moves c from CC to To
    expect(screen.getByTestId('tracker-note-moved-to')).toHaveTextContent('c@bajaj.com');
    openReview();
    expect(screen.getByTestId('tracker-review-moved-to-list')).toHaveTextContent('c@bajaj.com');
    expect(screen.getByTestId('tracker-review-totals')).toHaveTextContent('0 addresses will be ADDED, 0 addresses REMOVED and 1 address MOVED between To and CC.');
    fireEvent.click(screen.getByRole('button', { name: 'Back to editing' }));

    // Undo the move by hand + re-add a@ at the end (order-only) → nothing to save.
    fireEvent.click(screen.getByRole('button', { name: 'Remove c@bajaj.com from To' }));
    paste('CC', 'c@bajaj.com');
    fireEvent.click(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' }));
    paste('To', 'a@bajaj.com');
    expect(screen.getByTestId('tracker-status')).toHaveTextContent('No unsaved changes');
    expect(screen.getByRole('button', { name: /Review changes/ })).toBeDisabled();
  });

  it('CC paste of an address already in To is skipped and listed', async () => {
    await renderLoaded();
    paste('CC', 'a@bajaj.com, new@bajaj.com');
    expect(screen.getByTestId('tracker-note-in-to-cc')).toHaveTextContent('a@bajaj.com');
  });

  it('search filters the list; remove keeps focus in the list', async () => {
    await renderLoaded(view({ recipients: ['anil@bajaj.com', 'bina@bajaj.com', 'anand@bajaj.com'] }));
    fireEvent.change(screen.getByLabelText('Search To addresses'), { target: { value: 'AN' } });
    expect(within(screen.getByTestId('tracker-to-list')).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByTestId('tracker-to-search-count')).toHaveTextContent('2 of 3 match');
    fireEvent.click(screen.getByRole('button', { name: 'Remove anil@bajaj.com from To' }));
    expect(screen.getByRole('button', { name: 'Remove anand@bajaj.com from To' })).toHaveFocus();
  });

  it('removing every To address blocks saving with the reason', async () => {
    await renderLoaded(view({ recipients: ['a@bajaj.com'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' }));
    expect(screen.getByTestId('tracker-to-empty')).toHaveTextContent('at least one is needed');
    openReview();
    expect(screen.getByTestId('tracker-review-blockers')).toHaveTextContent('Add at least one address to To.');
    expect(screen.getByRole('button', { name: 'Confirm and save' })).toBeDisabled();
  });

  it('a stored invalid address is flagged (plain-English problem) and must be removed before saving', async () => {
    await renderLoaded(view({ recipients: ['a@bajaj.com', 'broken'], problems: ['1 entry is not a valid email address — To: "broken".'], parseError: 'Invalid payoutTracker setting: …' }));
    const banner = screen.getByTestId('tracker-parse-error');
    expect(banner).toHaveTextContent('1 entry is not a valid email address — To: "broken".');
    expect(banner).not.toHaveTextContent('payoutTracker');
    paste('CC', 'x@bajaj.com');
    openReview();
    expect(screen.getByTestId('tracker-review-blockers')).toHaveTextContent('Remove the 1 address marked “not valid”.');
    fireEvent.click(screen.getByRole('button', { name: 'Back to editing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove broken from To' }));
    openReview();
    expect(screen.queryByTestId('tracker-review-blockers')).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm and save' })).toBeEnabled();
  });

  it('409 → message; plain Reload drops my draft', async () => {
    await renderLoaded();
    paste('To', 'new@bajaj.com');
    openReview();
    putMock.mockResolvedValue({ success: false, error: 'Someone changed this list — reload', status: 409 });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    const stale = await screen.findByTestId('tracker-stale');
    expect(stale).toHaveTextContent('Someone changed this list — reload');
    expect(stale).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Confirm and save' })).toBeDisabled();
    getMock.mockResolvedValueOnce(ok(view({ recipients: ['other@bajaj.com'], version: 'v2' })));
    fireEvent.click(screen.getByRole('button', { name: 'Reload (discard my changes)' }));
    expect(await screen.findByRole('button', { name: 'Remove other@bajaj.com from To' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove new@bajaj.com from To' })).toBeNull();
  });

  it('identity 409 (another sign-in) → no stale/reload handling, no error of its own; the draft is kept', async () => {
    await renderLoaded();
    paste('To', 'new@bajaj.com');
    openReview();
    putMock.mockResolvedValue({ success: false, error: 'This page belongs to a different sign-in. Reload the page to continue.', status: 409, identityChanged: true, code: 'SESSION_IDENTITY_CHANGED' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await waitFor(() => expect(putMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm and save' })).toBeEnabled());
    expect(screen.queryByTestId('tracker-stale')).toBeNull();
    expect(screen.queryByText(/different sign-in/)).toBeNull();
  });

  it('409 → "Reload and re-apply my changes": fresh lists + my adds/removes, back to review, saves with the NEW version', async () => {
    await renderLoaded();
    paste('To', 'mine@bajaj.com');
    fireEvent.click(screen.getByRole('button', { name: 'Remove b@bajaj.com from To' }));
    openReview();
    putMock.mockResolvedValueOnce({ success: false, error: 'Someone changed this list — reload', status: 409 });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await screen.findByTestId('tracker-stale');
    const fresh = view({ recipients: ['a@bajaj.com', 'b@bajaj.com', 'theirs@bajaj.com'], cc: ['c@bajaj.com'], version: 'v-fresh' });
    getMock.mockResolvedValueOnce(ok(fresh));
    fireEvent.click(screen.getByRole('button', { name: 'Reload and re-apply my changes' }));
    expect(await screen.findByTestId('tracker-reapplied')).toHaveTextContent('re-applied your changes');
    expect(screen.getByTestId('tracker-review-added-to-list')).toHaveTextContent('mine@bajaj.com');
    expect(screen.getByTestId('tracker-review-removed-to-list')).toHaveTextContent('b@bajaj.com');
    putMock.mockResolvedValueOnce(saveResult(view({ recipients: ['a@bajaj.com', 'theirs@bajaj.com', 'mine@bajaj.com'] })));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await waitFor(() => expect(putMock).toHaveBeenLastCalledWith(PUT_URL, {
      recipients: ['a@bajaj.com', 'theirs@bajaj.com', 'mine@bajaj.com'], cc: ['c@bajaj.com'], expectedVersion: 'v-fresh',
    }));
  });

  it('Discard while stale reloads from the server (the next save does not 409 on the old version)', async () => {
    await renderLoaded();
    paste('To', 'new@bajaj.com');
    openReview();
    putMock.mockResolvedValueOnce({ success: false, error: 'Someone changed this list — reload', status: 409 });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await screen.findByTestId('tracker-stale');
    fireEvent.click(screen.getByRole('button', { name: 'Back to editing' }));
    getMock.mockResolvedValueOnce(ok(view({ recipients: ['fresh@bajaj.com'], version: 'v-fresh' })));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(await screen.findByRole('button', { name: 'Remove fresh@bajaj.com from To' })).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('tracker-stale')).toBeNull();
  });

  it('a 400 from the server is shown in the review, nothing lost', async () => {
    await renderLoaded();
    paste('To', 'new@bajaj.com');
    openReview();
    putMock.mockResolvedValue({ success: false, error: 'Nothing was saved. 1 entry is not a valid email address — To: "x".', status: 400 });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    expect(await screen.findByTestId('tracker-save-error')).toHaveTextContent('Nothing was saved.');
    fireEvent.click(screen.getByRole('button', { name: 'Back to editing' }));
    expect(screen.getByRole('button', { name: 'Remove new@bajaj.com from To' })).toBeInTheDocument();
  });

  it('saving: busy state, and a double Confirm sends ONE request', async () => {
    await renderLoaded();
    paste('To', 'new@bajaj.com');
    openReview();
    putMock.mockReturnValue(new Promise(() => {}));
    const confirm = screen.getByRole('button', { name: 'Confirm and save' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back to editing' })).toBeDisabled();
    expect(putMock).toHaveBeenCalledTimes(1);
  });

  it('Discard changes restores the saved lists', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByRole('button', { name: 'Remove a@bajaj.com from To' })).toBeInTheDocument();
    expect(screen.getByTestId('tracker-status')).toHaveTextContent('No unsaved changes');
  });

  it('read-only (Gifsy staff): lists + search, plain wording, no add/remove/review', async () => {
    await renderLoaded(view({ canEdit: false }));
    expect(screen.getByTestId('tracker-read-only')).toHaveTextContent("can't change them — only a Gifsy Admin or the client's own admin can");
    expect(screen.getByTestId('tracker-read-only')).not.toHaveTextContent('tenancy');
    expect(screen.getByLabelText('Search To addresses')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Review changes/ })).toBeNull();
  });
});

describe('PayoutTrackerRecipientsSection — client admin portal', () => {
  it('uses the session-scoped endpoints, client wording, and saves', async () => {
    const v = view();
    getMock.mockResolvedValue(ok(v));
    render(<PayoutTrackerRecipientsSection audience="client" tone="light" />);
    expect(await screen.findByRole('heading', { name: 'Daily payout-tracker email' })).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledWith('/api/admin/payout-tracker');
    expect(screen.getByTestId('tracker-info')).toHaveTextContent('Time, days and on/off are set by Gifsy — contact your Gifsy team to change them.');
    expect(screen.getByTestId('tracker-info')).not.toHaveTextContent('tech team');
    paste('CC', 'new@bajaj.com');
    openReview();
    putMock.mockResolvedValue(saveResult(view({ cc: ['c@bajaj.com', 'new@bajaj.com'] })));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and save' }));
    await waitFor(() => expect(putMock).toHaveBeenCalledWith('/api/admin/payout-tracker/recipients', {
      recipients: ['a@bajaj.com', 'b@bajaj.com'], cc: ['c@bajaj.com', 'new@bajaj.com'], expectedVersion: v.version,
    }));
  });

  it('renders NOTHING while loading and when the client has no daily email (e.g. Deoleo)', async () => {
    let resolve!: (v: unknown) => void;
    getMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const { container } = render(<PayoutTrackerRecipientsSection audience="client" tone="light" />);
    expect(container).toBeEmptyDOMElement();
    await act(async () => { resolve(ok(view({ configured: false, recipients: [], cc: [], version: null, updatedAt: null }))); });
    expect(container).toBeEmptyDOMElement();
  });

  it('a load failure is shown (not hidden) with Retry', async () => {
    getMock.mockResolvedValue({ success: false, error: 'Server error', status: 500 });
    render(<PayoutTrackerRecipientsSection audience="client" tone="light" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the daily email settings: Server error');
  });
});
