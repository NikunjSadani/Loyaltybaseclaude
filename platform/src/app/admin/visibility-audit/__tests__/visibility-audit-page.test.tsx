/// <reference types="vitest/globals" />
/**
 * /admin/visibility-audit — client Visibility Audit (Visibility campaigns). Role matrix (auditor vs head office vs
 * plain MIS / no grant vs switch-off tenant vs other roles), On hold badge + who held it, the review drawer (photos,
 * campaign form answers, history), reject reason required + re-take note, hold flow (reason required), conflict
 * ("someone else already decided") re-read, one decision per click, and error states. Standing captures (campaignId
 * null — campaigns are additive, owner 2027-01-01) are listed too, with a "Standing (no campaign)" filter option.
 * Run: npx vitest run src/app/admin/visibility-audit
 */
import React from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AuditCaptureDetail, AuditQueueRow, AuditQueueResponse } from '@/lib/visibility-audit';

const session = vi.hoisted(() => ({ current: { role: 'MIS_USER', name: 'A', userId: 'me', canManageSchemes: false } as Record<string, unknown> }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => session.current }));
const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/admin/visibility-audit',
}));

import Page from '../page';

const CAMPAIGNS_OFF = 'Visibility campaigns are not turned on for this client.';
const NO_GRANT =
  'You do not have Visibility Auditor access for this client. Head office can turn it on for you on the Auditor access screen.';

const row = (over: Partial<AuditQueueRow> = {}): AuditQueueRow => ({
  id: 'c1',
  outletId: 'o1',
  outletCode: 'OUT-1',
  outletName: 'Sharma Stores',
  state: 'Maharashtra',
  zone: 'West',
  windowKey: '2027-01-P1',
  month: '2027-01',
  campaignId: 'camp1',
  campaignName: 'Olive Jan push',
  status: 'SUBMITTED',
  reviewState: 'PENDING',
  reviewLabel: 'Waiting for review',
  hold: null,
  capturedAt: '2027-01-02T05:00:00.000Z',
  receivedAt: '2027-01-02T05:01:00.000Z',
  geoFenceOk: true,
  submittedBy: { name: 'Ravi', employeeCode: 'E1' },
  ...over,
});

const queue = (rows: AuditQueueRow[], counts: Partial<AuditQueueResponse['counts']> = {}): AuditQueueResponse => ({
  captures: rows,
  counts: { PENDING: 0, ON_HOLD: 0, APPROVED: 0, REJECTED: 0, CHANGES_REQUESTED: 0, ...counts },
  pagination: { page: 1, limit: 25, total: rows.length, pages: 1 },
});

const detail = (over: Partial<AuditCaptureDetail> = {}): AuditCaptureDetail => ({
  ...row(),
  formVersion: 2,
  formValues: { photo1: 'k1', shelf: 'Front', facings: 4 },
  fieldLabels: { shelf: 'Shelf position', facings: 'Facings count' },
  media: [
    { fieldId: 'photo1', key: 'k1', url: '/v1/visibility/audit/captures/media?key=k1', label: 'Shelf photo', geo: { lat: 19.1, lng: 72.8 }, fenceStatus: 'inside' },
  ],
  photoReviews: {},
  reviewHistory: [
    { id: 'h1', action: 'SUBMITTED', actionLabel: 'Submitted photos', reasonCode: null, reason: null, actorName: 'Ravi', actorRole: 'SALES_SO', createdAt: '2027-01-02T05:01:00.000Z' },
  ],
  campaign: { id: 'camp1', name: 'Olive Jan push', instructions: 'Shoot the end cap.', sampleImageUrls: [] },
  canApprove: true,
  canReject: true,
  canHold: true,
  readOnlyReason: null,
  monthEnded: false,
  currentVersion: 1,
  geo: [],
  geoFence: { geoFenceOk: true, distanceMeters: 34.4, captureLat: 19.1, captureLng: 72.8, captureAccuracy: 20 },
  ...over,
});

const ok = (data: unknown, status = 200) => ({ ok: true, status, json: async () => ({ success: true, data }) });
const fail = (message: string, status: number) => ({ ok: false, status, json: async () => ({ success: false, error: message }) });

type Handler = (url: string, init?: RequestInit) => unknown;
let fetchMock: ReturnType<typeof vi.fn>;
const AUDIT_CAMPAIGNS = '/api/visibility/audit/campaigns';
/** Every audit caller reads the campaign names; unless a test answers it itself, it gets an empty list. */
function route(h: Handler, handlesCampaigns = false) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
    !handlesCampaigns && url === AUDIT_CAMPAIGNS ? ok({ campaigns: [] }) : h(url, init),
  );
}
const calls = (pred: (url: string, init?: RequestInit) => boolean) =>
  fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i as RequestInit | undefined));
const isList = (u: string) => u.startsWith('/api/visibility/audit/captures?') || u === '/api/visibility/audit/captures';

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  session.current = { role: 'MIS_USER', name: 'A', userId: 'me', canManageSchemes: false };
  nav.replace.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const asRole = (role: string) => {
  session.current = { role, name: 'A', userId: 'me', canManageSchemes: false };
};

describe('/admin/visibility-audit — role matrix', () => {
  it.each(['GIFSY_STAFF', 'SALES_ASM'])('%s: a plain note, no API call', async (role) => {
    asRole(role);
    render(<Page />);
    expect(await screen.findByTestId('audit-role-note')).toHaveTextContent('for Visibility Auditors, head office and Gifsy admins');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('switch off (e.g. Bajaj): the server refusal is shown, no queue', async () => {
    asRole('CLIENT_ADMIN');
    route((u) => (isList(u) ? fail(CAMPAIGNS_OFF, 403) : fail('Visibility campaigns are not turned on for this client.', 403)));
    render(<Page />);
    expect(await screen.findByTestId('audit-refused')).toHaveTextContent(CAMPAIGNS_OFF);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('plain MIS user (no grant): the server refusal is shown, no queue', async () => {
    route(() => fail(NO_GRANT, 403));
    render(<Page />);
    expect(await screen.findByTestId('audit-refused')).toHaveTextContent(NO_GRANT);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('auditor: pending queue, no hold badge / Auditor access link; campaign names from the AUDIT list (never the head-office route)', async () => {
    route((u) => {
      if (u === '/api/visibility/audit/campaigns') return ok({ campaigns: [{ id: 'camp2', name: 'Spring shelf', startMonth: '2027-02', endMonth: '2027-03', status: 'SCHEDULED', statusLabel: 'Scheduled' }] });
      return isList(u) ? ok(queue([row()], { PENDING: 1, ON_HOLD: 2 })) : fail('x', 500);
    }, true);
    render(<Page />);
    expect(await screen.findByTestId('audit-row-c1')).toHaveTextContent('Sharma Stores');
    expect(screen.queryByTestId('audit-hold-badge')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Auditor access/ })).not.toBeInTheDocument();
    expect(calls((u) => u.startsWith('/api/visibility/campaigns')).length).toBe(0);
    expect(calls(isList)[0][0]).toContain('status=PENDING');
    // every campaign of the tenant — also one with no capture in the queue yet
    expect(await screen.findByRole('option', { name: 'Spring shelf (Scheduled)' })).toBeInTheDocument();
  });

  it('campaign list read fails → falls back to the campaigns seen in the queue, and says so', async () => {
    route((u) => (isList(u) ? ok(queue([row()], { PENDING: 1 })) : fail('Server error', 500)), true);
    render(<Page />);
    expect(await screen.findByRole('option', { name: 'Olive Jan push' })).toBeInTheDocument();
    expect(await screen.findByText(/Couldn't load the campaign list: Server error/)).toHaveTextContent('seen in this queue so far');
  });

  it('auditor: a held capture is read-only ("On hold — waiting for head office"), no decision buttons', async () => {
    const held = row({ reviewState: 'ON_HOLD', reviewLabel: 'On hold', hold: { heldAt: '2027-01-03T06:00:00.000Z', heldBy: { id: 'a2', name: 'Priya', role: 'MIS_USER' }, reason: 'Logo unclear' } });
    route((u) => {
      if (isList(u)) return ok(queue([held], { ON_HOLD: 1 }));
      if (u === '/api/visibility/audit/captures/c1')
        return ok({ capture: detail({ ...held, canApprove: false, canReject: false, canHold: false, readOnlyReason: 'On hold — waiting for head office' }) });
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    expect(await within(drawer).findByTestId('drawer-readonly')).toHaveTextContent('On hold — waiting for head office');
    expect(within(drawer).getByTestId('drawer-hold')).toHaveTextContent('Put on hold by Priya (Visibility Auditor)');
    expect(within(drawer).queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument();
    expect(within(drawer).queryByTestId('audit-actions')).not.toBeInTheDocument();
  });

  it('S7: a photo already rejected by Gifsy → no Approve button, the reason is shown; Reject / hold still offered', async () => {
    const why = 'Cannot approve: Gifsy rejected the photo "Shelf photo" — the rep must take it again first. You can still reject or put it on hold.';
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1') return ok({ capture: detail({ canApprove: false, approveBlockedReason: why }) });
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    expect(await within(drawer).findByTestId('drawer-approve-blocked')).toHaveTextContent(why);
    expect(within(drawer).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Put on hold' })).toBeInTheDocument();
  });

  it('head office: loud On hold badge, who held it on the row, badge opens the On hold list, Auditor access link', async () => {
    asRole('CLIENT_ADMIN');
    const held = row({ id: 'c9', reviewState: 'ON_HOLD', reviewLabel: 'On hold', hold: { heldAt: '2027-01-03T06:00:00.000Z', heldBy: { id: 'a2', name: 'Priya', role: 'MIS_USER' }, reason: 'Logo unclear' } });
    route((u) => {
      if (u === '/api/visibility/audit/campaigns') return ok({ campaigns: [{ id: 'camp1', name: 'Olive Jan push', startMonth: '2027-01', endMonth: '2027-01', status: 'LIVE', statusLabel: 'Live' }] });
      if (isList(u)) return u.includes('status=ON_HOLD') ? ok(queue([held], { PENDING: 1, ON_HOLD: 3 })) : ok(queue([row()], { PENDING: 1, ON_HOLD: 3 }));
      return fail('x', 500);
    }, true);
    render(<Page />);
    const badge = await screen.findByTestId('audit-hold-badge');
    expect(badge).toHaveTextContent('3 on hold — waiting for you');
    expect(screen.getByRole('link', { name: /Auditor access/ })).toHaveAttribute('href', '/admin/visibility-audit/access');
    expect(await screen.findByRole('option', { name: 'Olive Jan push (Live)' })).toBeInTheDocument();
    fireEvent.click(badge);
    expect(await screen.findByTestId('audit-row-hold-c9')).toHaveTextContent('By Priya (Visibility Auditor)');
    expect(screen.getByTestId('audit-row-hold-c9')).toHaveTextContent('Logo unclear');
    expect(screen.getByRole('button', { name: /^On hold/, pressed: true })).toBeInTheDocument();
  });

  it('head office: a held capture can be approved (no hold button)', async () => {
    asRole('CLIENT_ADMIN');
    const held = row({ reviewState: 'ON_HOLD', reviewLabel: 'On hold', hold: { heldAt: '2027-01-03T06:00:00.000Z', heldBy: { id: 'a2', name: 'Priya', role: 'MIS_USER' }, reason: 'Logo unclear' } });
    let approved = false;
    route((u, init) => {
      if (u === '/api/visibility/audit/campaigns') return ok({ campaigns: [] });
      if (isList(u)) return ok(queue([held], { ON_HOLD: 1 }));
      if (u === '/api/visibility/audit/captures/c1/approve' && init?.method === 'POST') {
        approved = true;
        return ok({ capture: row({ status: 'APPROVED', reviewState: 'APPROVED', reviewLabel: 'Approved' }), warnings: [] });
      }
      if (u === '/api/visibility/audit/captures/c1')
        return ok({
          capture: approved
            ? detail({ status: 'APPROVED', reviewState: 'APPROVED', reviewLabel: 'Approved', canApprove: false, canReject: false, canHold: false, readOnlyReason: 'This capture is approved — nothing left to review.' })
            : detail({ ...held, canHold: false }),
        });
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    const approve = await within(drawer).findByRole('button', { name: 'Approve' });
    expect(within(drawer).queryByRole('button', { name: 'Put on hold' })).not.toBeInTheDocument();
    fireEvent.click(approve);
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('Approved.');
    expect(await within(drawer).findByTestId('drawer-readonly')).toHaveTextContent('approved');
    await waitFor(() => expect(calls(isList).length).toBeGreaterThanOrEqual(2)); // the queue re-read quietly
  });
});

describe('/admin/visibility-audit — review drawer', () => {
  const setup = (decisions: Handler = () => fail('x', 500)) => {
    route((u, init) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (init?.method === 'POST') return decisions(u, init);
      if (u === '/api/visibility/audit/captures/c1') return ok({ capture: detail() });
      return fail('x', 500);
    });
    render(<Page />);
  };
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    await within(drawer).findByRole('button', { name: 'Approve' });
    return drawer;
  };

  it('shows photos (same-origin audit media), per-photo geotag, campaign form answers with labels, instructions, history', async () => {
    setup();
    const drawer = await open();
    const img = within(drawer).getByRole('img', { name: /Shelf photo/ });
    expect(img).toHaveAttribute('src', '/api/visibility/audit/captures/media?key=k1');
    expect(within(drawer).getByTestId('audit-photo-photo1')).toHaveTextContent('19.10000, 72.80000');
    expect(within(drawer).getByTestId('audit-photo-photo1')).toHaveTextContent('In fence');
    const answers = within(drawer).getByTestId('audit-answers');
    expect(answers).toHaveTextContent('Shelf position');
    expect(answers).toHaveTextContent('Front');
    expect(answers).toHaveTextContent('Facings count');
    expect(answers).not.toHaveTextContent('k1'); // photo field is not repeated as an answer
    expect(drawer).toHaveTextContent('campaign form v2');
    expect(drawer).toHaveTextContent('Shoot the end cap.');
    expect(within(drawer).getByTestId('audit-history')).toHaveTextContent('Ravi · Submitted photos');
  });

  it('duplicate photo: one warning line per other capture (deduped by captureId) with outlet · stream · month (window)', async () => {
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1') {
        return ok({
          capture: detail({
            duplicateMatches: [
              { hash: 'h1', captureId: 'c9', outletCode: 'OUT-9', windowKey: '2026-12', campaignId: null, stream: 'Standing' },
              { hash: 'h2', captureId: 'c9', outletCode: 'OUT-9', windowKey: '2026-12', campaignId: null, stream: 'Standing' },
              { hash: 'h1', captureId: 'c7', outletCode: 'OUT-7', windowKey: '2027-01-P1', campaignId: 'camp2', stream: 'Olive Feb push' },
            ],
          }),
        });
      }
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await open();
    const box = within(drawer).getByTestId('drawer-duplicates');
    expect(within(box).getByRole('heading', { name: 'Duplicate photo' })).toBeInTheDocument();
    expect(within(box).getAllByTestId('drawer-duplicate-match').map((li) => li.textContent)).toEqual([
      'Same photo as OUT-9 · Standing · December 2026 (2026-12)',
      'Same photo as OUT-7 · Olive Feb push · January 2027 (2027-01-P1)',
    ]);
  });

  it('no duplicate matches (absent or empty) → no duplicate warning', async () => {
    setup();
    const drawer = await open();
    expect(within(drawer).queryByTestId('drawer-duplicates')).not.toBeInTheDocument();
  });

  it('reject: a reason is required (no request without one); the re-take note is shown; the reason code is sent', async () => {
    setup((u) => (u.endsWith('/reject') ? ok({ capture: row({ status: 'REJECTED' }), warnings: [], retakePossible: true }) : fail('x', 500)));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject' }));
    expect(within(drawer).getByTestId('audit-reject-note')).toHaveTextContent('The rep will be asked to take the photos again');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject capture' }));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Choose a reason for the rejection.');
    expect(calls((u, i) => u.endsWith('/reject') && i?.method === 'POST').length).toBe(0);
    fireEvent.change(within(drawer).getByLabelText('Reason for rejecting (required)'), { target: { value: 'BLURRY' } });
    fireEvent.change(within(drawer).getByLabelText('Note for the rep (optional)'), { target: { value: ' too dark ' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject capture' }));
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('the rep has been asked to take the photos again');
    const [, init] = calls((u) => u.endsWith('/reject'))[0];
    // expectedVersion = the detail's currentVersion (stale-review guard)
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ reasonCode: 'BLURRY', reason: 'too dark', expectedVersion: 1 });
  });

  it('reject after the month ended: warns before, and the server warning is shown loudly after', async () => {
    route((u, init) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (init?.method === 'POST')
        return ok({ capture: row({ status: 'REJECTED' }), warnings: ['The month for this capture has ended — the rep can no longer re-take it.'], retakePossible: false });
      return ok({ capture: detail({ monthEnded: true }) });
    });
    render(<Page />);
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject' }));
    expect(within(drawer).getByTestId('audit-reject-note')).toHaveTextContent('the rep can no longer re-take it');
    fireEvent.change(within(drawer).getByLabelText('Reason for rejecting (required)'), { target: { value: 'WRONG_OUTLET' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject capture' }));
    const notice = await within(drawer).findByTestId('drawer-notice');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('can no longer re-take it');
  });

  it('hold: a reason is required; with one it is sent and head office is said to decide', async () => {
    setup((u) => (u.endsWith('/hold') ? ok({ capture: row({ reviewState: 'ON_HOLD' }), warnings: [] }) : fail('x', 500)));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Put on hold' }));
    const submit = within(drawer).getAllByRole('button', { name: 'Put on hold' }).at(-1)!;
    fireEvent.click(submit);
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Please give a reason for putting this capture on hold.');
    expect(calls((u) => u.endsWith('/hold')).length).toBe(0);
    fireEvent.change(within(drawer).getByLabelText('Why put it on hold? (required)'), { target: { value: 'Logo unclear' } });
    fireEvent.click(within(drawer).getAllByRole('button', { name: 'Put on hold' }).at(-1)!);
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('head office has been told');
    const [, init] = calls((u) => u.endsWith('/hold'))[0];
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ reason: 'Logo unclear', expectedVersion: 1 });
  });

  it('approve sends the version on screen (currentVersion → expectedVersion); a re-take meanwhile (409) re-reads', async () => {
    let retaken = false;
    route((u, init) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (init?.method === 'POST') {
        retaken = true;
        return fail('This capture changed while you were looking at it. Reload to see the latest.', 409);
      }
      if (u === '/api/visibility/audit/captures/c1') return ok({ capture: detail({ currentVersion: retaken ? 3 : 2 }) });
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('Someone else has already acted on this capture');
    const [, init] = calls((u) => u.endsWith('/approve'))[0];
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ expectedVersion: 2 });
    // the re-read detail (version 3) is what the next decision would send
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls((u) => u.endsWith('/approve')).length).toBe(2));
    expect(JSON.parse(String((calls((u) => u.endsWith('/approve'))[1][1] as RequestInit).body))).toEqual({ expectedVersion: 3 });
  });

  it('shows the capture distance + accuracy from the outlet (same as the Gifsy review), and a GPS answer its own distance', async () => {
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1')
        return ok({
          capture: detail({
            formValues: { photo1: 'k1', loc: { lat: 19.1, lng: 72.8, accuracy: 12 } },
            fieldLabels: { loc: 'Shop location' },
            geo: [{ fieldId: 'loc', label: 'Shop location', value: { lat: 19.1, lng: 72.8 }, usedForFence: true, ownDistanceMeters: 1260 }],
          }),
        });
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await open();
    expect(within(drawer).getByTestId('drawer-distance')).toHaveTextContent('Taken 34 m from the outlet (±20 m)');
    expect(within(drawer).getByTestId('audit-answers')).toHaveTextContent('1.3 km from the outlet');
  });

  it('no distance known (fence off / no outlet location) → no distance line, never a made-up number', async () => {
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1')
        return ok({ capture: detail({ geoFence: { geoFenceOk: null, distanceMeters: null, captureLat: null, captureLng: null, captureAccuracy: null } }) });
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await open();
    expect(within(drawer).queryByTestId('drawer-distance')).not.toBeInTheDocument();
  });

  it('conflict: someone else already decided → says so, re-reads the capture and the queue', async () => {
    let decidedElsewhere = false;
    route((u, init) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (init?.method === 'POST') {
        decidedElsewhere = true;
        return fail('This capture has already been reviewed. Refresh to see the latest.', 400);
      }
      return ok({
        capture: decidedElsewhere
          ? detail({ status: 'APPROVED', reviewState: 'APPROVED', reviewLabel: 'Approved', canApprove: false, canReject: false, canHold: false, readOnlyReason: 'This capture is approved — nothing left to review.' })
          : detail(),
      });
    });
    render(<Page />);
    const drawer = await open();
    const listReadsBefore = calls(isList).length;
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    const notice = await within(drawer).findByTestId('drawer-notice');
    expect(notice).toHaveTextContent('Someone else has already acted on this capture');
    expect(notice).toHaveTextContent('already been reviewed');
    expect(await within(drawer).findByTestId('drawer-state')).toHaveTextContent('Approved');
    expect(within(drawer).queryByTestId('audit-actions')).not.toBeInTheDocument();
    await waitFor(() => expect(calls(isList).length).toBeGreaterThan(listReadsBefore));
  });

  it('409 (capture changed) is treated as a conflict too', async () => {
    setup(() => fail('This capture changed while you were looking at it. Reload to see the latest.', 409));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('Someone else has already acted on this capture');
  });

  it('one decision per click: a fast double click sends one request and the buttons are disabled meanwhile', async () => {
    let release: (v: unknown) => void = () => undefined;
    setup(() => new Promise((r) => { release = r; }));
    const drawer = await open();
    const approve = within(drawer).getByRole('button', { name: 'Approve' });
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() => expect(within(drawer).getByRole('button', { name: 'Reject' })).toBeDisabled());
    expect(calls((u) => u.endsWith('/approve')).length).toBe(1);
    release(ok({ capture: row({ status: 'APPROVED' }), warnings: [] }));
    expect(await within(drawer).findByTestId('drawer-notice')).toBeInTheDocument();
  });

  it('an unexpected refusal says nothing was changed, with the server words', async () => {
    setup(() => fail('You do not have Visibility Auditor access for this client.', 403));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('Nothing was changed: You do not have Visibility Auditor access');
  });

  it('approve with a server warning (required photo missing) shows the warning loudly', async () => {
    setup(() => ok({ capture: row(), warnings: ['A required photo is missing — the capture is still waiting for review until the rep adds it.'] }));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    const notice = await within(drawer).findByTestId('drawer-notice');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('A required photo is missing');
  });
});

describe('/admin/visibility-audit — standing captures (campaigns are additive)', () => {
  const standingRow = (over: Partial<AuditQueueRow> = {}) =>
    row({ id: 's1', outletName: 'Gupta Kirana', campaignId: null, campaignName: 'Standing', ...over });

  it('the queue lists standing and campaign captures; the Campaign filter has "Standing (no campaign)" → campaignId=STANDING', async () => {
    route((u) => (isList(u) ? ok(queue([row(), standingRow()], { PENDING: 2 })) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-row-s1')).toHaveTextContent('Standing');
    expect(screen.getByTestId('audit-row-c1')).toHaveTextContent('Olive Jan push');
    const select = screen.getByLabelText('Campaign') as HTMLSelectElement;
    expect(within(select).getByRole('option', { name: 'All captures' })).toHaveValue('');
    expect(within(select).getByRole('option', { name: 'Standing (no campaign)' })).toHaveValue('STANDING');
    // a standing row never becomes a "seen campaign" option
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).not.toContain('Standing');
    fireEvent.change(select, { target: { value: 'STANDING' } });
    await waitFor(() => expect(calls((u) => u.includes('campaignId=STANDING')).length).toBe(1));
    expect(calls((u) => u.includes('campaignId=STANDING'))[0][0]).toContain('page=1');
  });

  it('standing capture detail (campaign null): no campaign brief, no crash, "Standing (no campaign)" in the header', async () => {
    route((u) => {
      if (isList(u)) return ok(queue([standingRow()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/s1')
        return ok({ capture: detail({ ...standingRow(), campaign: null }) });
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Gupta Kirana' }));
    const drawer = await screen.findByTestId('audit-drawer');
    await within(drawer).findByRole('button', { name: 'Approve' });
    expect(within(drawer).getByTestId('drawer-campaign')).toHaveTextContent('Standing (no campaign)');
    expect(within(drawer).queryByTestId('drawer-campaign-brief')).not.toBeInTheDocument();
    expect(drawer).not.toHaveTextContent('What the rep was asked to photograph');
    expect(drawer).toHaveTextContent('(form v2)');
    expect(drawer).not.toHaveTextContent('campaign form v2');
  });

  it('campaign capture detail keeps its campaign name + brief', async () => {
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1') return ok({ capture: detail() });
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    await within(drawer).findByRole('button', { name: 'Approve' });
    expect(within(drawer).getByTestId('drawer-campaign')).toHaveTextContent('Campaign Olive Jan push');
    expect(within(drawer).getByTestId('drawer-campaign-brief')).toHaveTextContent('Shoot the end cap.');
  });

  it('subtitles say the queue holds standing and campaign captures', async () => {
    route((u) => (isList(u) ? ok(queue([])) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-subtitle')).toHaveTextContent('standing and campaign');
    expect(await screen.findByTestId('audit-empty')).toHaveTextContent('standing and campaign');
  });
});

describe('/admin/visibility-audit — list states', () => {
  it('load error: says so with Retry, and Retry re-reads', async () => {
    let n = 0;
    route((u) => {
      if (!isList(u)) return fail('x', 500);
      n += 1;
      return n === 1 ? fail('Something went wrong (error 500). Please try again.', 500) : ok(queue([row()], { PENDING: 1 }));
    });
    render(<Page />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load the captures");
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('audit-row-c1')).toBeInTheDocument();
  });

  it('empty: plain words, says when filters are the reason', async () => {
    route((u) => (isList(u) ? ok(queue([])) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-empty')).toHaveTextContent('No captures in “Waiting for review”.');
    expect(screen.getByTestId('audit-empty')).not.toHaveTextContent('match these filters');
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-12' } });
    await waitFor(() => expect(calls((u) => u.includes('month=2026-12')).length).toBe(1));
    expect(await screen.findByTestId('audit-empty')).toHaveTextContent('No captures match these filters.');
  });

  it('empty with filters: "Clear filters" inside the empty state clears them and re-reads', async () => {
    route((u) => (isList(u) ? ok(queue([])) : fail('x', 500)));
    render(<Page />);
    await screen.findByTestId('audit-empty');
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-12' } });
    fireEvent.click(await screen.findByTestId('audit-empty-clear'));
    expect(screen.getByLabelText('Month')).toHaveValue('');
    await waitFor(() => expect(screen.getByTestId('audit-empty')).toHaveTextContent('No captures in “Waiting for review”.'));
    const last = String(calls(isList).at(-1)![0]);
    expect(last).not.toContain('month=');
  });

  it('text filters apply by themselves after a short pause (no Apply button), back on page 1', async () => {
    route((u) => (isList(u) ? ok(queue([row()], { PENDING: 1 })) : fail('x', 500)));
    render(<Page />);
    await screen.findByTestId('audit-row-c1');
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'Goa' } });
    fireEvent.change(screen.getByLabelText('Zone'), { target: { value: 'West' } });
    fireEvent.change(screen.getByLabelText('Outlet code or name'), { target: { value: 'OUT' } });
    // not on every keystroke
    expect(calls((u) => u.includes('state=Goa')).length).toBe(0);
    await waitFor(() => expect(calls((u) => u.includes('state=Goa') && u.includes('zone=West') && u.includes('q=OUT')).length).toBe(1));
    expect(calls((u) => u.includes('state=Goa'))[0][0]).toContain('page=1');
    // one request for the three boxes typed together (debounced), not three
    expect(calls((u) => u.includes('state=Goa')).length).toBe(1);
  });

  it('a filter change goes back to page 1', async () => {
    route((u) => {
      if (!isList(u)) return fail('x', 500);
      const onP2 = u.includes('page=2');
      return ok({ ...queue([row({ id: onP2 ? 'c2' : 'c1' })], { PENDING: 30 }), pagination: { page: onP2 ? 2 : 1, limit: 25, total: 30, pages: 2 } });
    });
    render(<Page />);
    await screen.findByTestId('audit-row-c1');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('audit-row-c2');
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-12' } });
    await waitFor(() => expect(calls((u) => u.includes('month=2026-12')).length).toBe(1));
    expect(calls((u) => u.includes('month=2026-12'))[0][0]).toContain('page=1');
  });

  it('a page that emptied (its rows were decided) clamps to the last page and re-reads — never "nothing to review"', async () => {
    route((u) => {
      if (!isList(u)) return fail('x', 500);
      if (u.includes('page=2')) return ok({ ...queue([], { PENDING: 25 }), pagination: { page: 2, limit: 25, total: 25, pages: 1 } });
      return ok({ ...queue([row()], { PENDING: 26 }), pagination: { page: 1, limit: 25, total: 26, pages: 2 } });
    });
    render(<Page />);
    await screen.findByTestId('audit-row-c1');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(calls((u) => u.includes('page=2')).length).toBe(1));
    await waitFor(() => expect(calls((u) => u.includes('page=1')).length).toBe(2));
    expect(await screen.findByTestId('audit-row-c1')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-empty')).not.toBeInTheDocument();
  });

  it('counts use Indian digit grouping (tabs, total, pagination)', async () => {
    asRole('CLIENT_ADMIN');
    route((u) =>
      isList(u)
        ? ok({ ...queue([row()], { PENDING: 123456, ON_HOLD: 1500 }), heldTotal: 123456, pagination: { page: 1, limit: 25, total: 123456, pages: 4939 } })
        : fail('x', 500),
    );
    render(<Page />);
    await screen.findByTestId('audit-row-c1');
    expect(screen.getByRole('button', { name: /^Waiting for review/ })).toHaveTextContent('Waiting for review (1,23,456)');
    expect(screen.getByRole('button', { name: /^All/ })).toHaveTextContent('All (1,24,956)');
    expect(screen.getByTestId('audit-list-heading')).toHaveTextContent('(1,23,456)');
    expect(screen.getByText(/Page 1 of 4,939/)).toHaveTextContent('1,23,456 captures');
    expect(screen.getByTestId('audit-hold-badge')).toHaveTextContent('1,23,456 on hold — waiting for you');
  });

  it('head office: the on-hold badge uses heldTotal (all held, whatever the filters), not the filtered count', async () => {
    asRole('CLIENT_ADMIN');
    route((u) => (isList(u) ? ok({ ...queue([row()], { PENDING: 1, ON_HOLD: 0 }), heldTotal: 7 }) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-hold-badge')).toHaveTextContent('7 on hold — waiting for you');
  });

  it('loading is announced with readable text', async () => {
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    render(<Page />);
    const loading = await screen.findByTestId('audit-loading');
    expect(loading).toHaveAttribute('aria-live', 'polite');
    expect(loading).toHaveTextContent('Loading captures…');
  });
});

describe('/admin/visibility-audit — subtitle per role', () => {
  afterEach(() => localStorage.removeItem('assumedBrand'));

  it('assumed Gifsy admin: says they can VIEW for the client; decisions belong to its auditors + head office', async () => {
    asRole('GIFSY_ADMIN');
    localStorage.setItem('assumedBrand', 'Deoleo');
    route((u) => (isList(u) ? ok(queue([])) : fail('x', 500)));
    render(<Page />);
    const sub = await screen.findByTestId('audit-subtitle');
    expect(sub).toHaveTextContent('viewing as a Gifsy admin for Deoleo');
    expect(sub).toHaveTextContent('You can view every visibility capture');
    expect(sub).toHaveTextContent('decisions belong to the client’s Visibility Auditors and head office');
    expect(sub).not.toHaveTextContent('you can decide');
    expect(sub).not.toHaveTextContent('your Visibility Auditors');
  });

  it('head office keeps its own wording', async () => {
    asRole('CLIENT_ADMIN');
    route((u) => (isList(u) ? ok(queue([])) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-subtitle')).toHaveTextContent('your Visibility Auditors');
  });
});

describe('/admin/visibility-audit — drawer: typed text and focus', () => {
  const openDrawer = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    await within(drawer).findByRole('button', { name: 'Approve' });
    return drawer;
  };
  const basic = () =>
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1') return ok({ capture: detail() });
      return fail('x', 500);
    });

  it('close (X) with a typed reject note asks first; Keep editing keeps the text; Discard closes', async () => {
    basic();
    render(<Page />);
    const drawer = await openDrawer();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject' }));
    fireEvent.change(within(drawer).getByLabelText('Note for the rep (optional)'), { target: { value: 'too dark' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    expect(within(drawer).getByTestId('drawer-discard-confirm')).toHaveTextContent('Discard what you typed?');
    expect(screen.getByTestId('audit-drawer')).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Keep editing' })).toHaveFocus();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Keep editing' }));
    expect(within(drawer).queryByTestId('drawer-discard-confirm')).not.toBeInTheDocument();
    expect(within(drawer).getByLabelText('Note for the rep (optional)')).toHaveValue('too dark');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByTestId('audit-drawer')).not.toBeInTheDocument());
  });

  it('Escape with a typed hold reason asks first (form kept); Escape again keeps editing', async () => {
    basic();
    render(<Page />);
    const drawer = await openDrawer();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Put on hold' }));
    const box = within(drawer).getByLabelText('Why put it on hold? (required)');
    fireEvent.change(box, { target: { value: 'Logo unclear' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(within(drawer).getByTestId('drawer-discard-confirm')).toBeInTheDocument();
    expect(within(drawer).getByLabelText('Why put it on hold? (required)')).toHaveValue('Logo unclear');
    fireEvent.keyDown(within(drawer).getByRole('button', { name: 'Keep editing' }), { key: 'Escape' });
    expect(within(drawer).queryByTestId('drawer-discard-confirm')).not.toBeInTheDocument();
    expect(within(drawer).getByLabelText('Why put it on hold? (required)')).toHaveValue('Logo unclear');
    // Discard from Escape closes only the form, not the drawer
    fireEvent.keyDown(within(drawer).getByLabelText('Why put it on hold? (required)'), { key: 'Escape' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Discard' }));
    expect(within(drawer).queryByLabelText('Why put it on hold? (required)')).not.toBeInTheDocument();
    expect(screen.getByTestId('audit-drawer')).toBeInTheDocument();
  });

  it('an empty open form closes without asking', async () => {
    basic();
    render(<Page />);
    const drawer = await openDrawer();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject' }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('audit-drawer')).not.toBeInTheDocument());
  });

  it('after approve, focus moves to the result line (never <body>)', async () => {
    let approved = false;
    route((u, init) => {
      if (isList(u)) return ok(queue(approved ? [] : [row()], { PENDING: approved ? 0 : 1 }));
      if (init?.method === 'POST') {
        approved = true;
        return ok({ capture: row({ reviewState: 'APPROVED' }), warnings: [] });
      }
      if (u === '/api/visibility/audit/captures/c1')
        return ok({
          capture: approved
            ? detail({ reviewState: 'APPROVED', reviewLabel: 'Approved', canApprove: false, canReject: false, canHold: false, readOnlyReason: 'This capture is approved — nothing left to review.' })
            : detail(),
        });
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await openDrawer();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    const notice = await within(drawer).findByTestId('drawer-notice');
    await waitFor(() => expect(notice).toHaveFocus());
    // closing after the row left the list → focus on the list heading, not <body>
    await waitFor(() => expect(screen.queryByTestId('audit-row-c1')).not.toBeInTheDocument());
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('audit-drawer')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('audit-list-heading')).toHaveFocus());
  });

  it('drawer loading is announced with readable text', async () => {
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1') return new Promise(() => undefined);
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const loading = await screen.findByTestId('drawer-loading');
    expect(loading).toHaveAttribute('aria-live', 'polite');
    expect(loading).toHaveTextContent('Loading the capture…');
  });
});

describe('/admin/visibility-audit — N6 deep link ?capture=<id> (the hold notification link)', () => {
  it('opens the drawer for a capture NOT on the first page (loaded by id); closing removes the param (other params kept)', async () => {
    asRole('CLIENT_ADMIN');
    window.history.replaceState(null, '', '/admin/visibility-audit?capture=c77&from=bell');
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 })); // c77 is not in the listed page
      if (u === '/api/visibility/audit/captures/c77')
        return ok({ capture: detail({ id: 'c77', outletName: 'Gupta Mart', outletCode: 'OUT-77', reviewState: 'ON_HOLD', reviewLabel: 'On hold' }) });
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await screen.findByTestId('audit-drawer');
    expect(await within(drawer).findByText(/Gupta Mart/)).toBeInTheDocument();
    expect(calls((u) => u === '/api/visibility/audit/captures/c77').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId('audit-row-c77')).not.toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('audit-drawer')).not.toBeInTheDocument());
    expect(nav.replace).toHaveBeenCalledTimes(1);
    expect(nav.replace).toHaveBeenCalledWith('/admin/visibility-audit?from=bell', { scroll: false });
  });

  it('only ?capture → closing replaces to the bare route; a later row drawer does not touch the URL', async () => {
    window.history.replaceState(null, '', '/admin/visibility-audit?capture=c1');
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/c1') return ok({ capture: detail() });
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await screen.findByTestId('audit-drawer');
    await within(drawer).findByRole('button', { name: 'Approve' });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('audit-drawer')).not.toBeInTheDocument());
    expect(nav.replace).toHaveBeenCalledWith('/admin/visibility-audit', { scroll: false });
    // (the test router is a mock — the address is cleared by hand, as the real router would)
    window.history.replaceState(null, '', '/admin/visibility-audit');
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const again = await screen.findByTestId('audit-drawer');
    await within(again).findByRole('button', { name: 'Approve' });
    fireEvent.click(within(again).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('audit-drawer')).not.toBeInTheDocument());
    expect(nav.replace).toHaveBeenCalledTimes(1);
  });

  it('an unknown / not-allowed capture id → the drawer shows the server refusal (never a blank drawer)', async () => {
    window.history.replaceState(null, '', '/admin/visibility-audit?capture=nope');
    route((u) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (u === '/api/visibility/audit/captures/nope') return fail('Capture not found.', 404);
      return fail('x', 500);
    });
    render(<Page />);
    const drawer = await screen.findByTestId('audit-drawer');
    expect(await within(drawer).findByText(/Capture not found\./)).toBeInTheDocument();
  });

  it('no ?capture → no drawer opens, no URL change', async () => {
    route((u) => (isList(u) ? ok(queue([row()], { PENDING: 1 })) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-row-c1')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-drawer')).not.toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled();
  });
});
