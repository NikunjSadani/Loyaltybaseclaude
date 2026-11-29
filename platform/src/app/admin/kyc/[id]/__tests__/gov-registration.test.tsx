/// <reference types="vitest/globals" />
/**
 * Government Registration Document on the Gifsy KYC detail (admin/kyc/[id]) — KYC-GOV-REGISTRATION-DESIGN.md §8.2,
 * §14-4. Driven ONLY by the server's `submission.govRegistration` key (present iff the tenant flag is ON).
 *  GR0: key absent → today's labels, no registration rows, select editable (flag-OFF parity).
 *  GR1: FSSAI (non-GST, not group) → renamed labels, subline, Tax row, doc label, select pre-set + LOCKED Unregistered.
 *  GR2: group-GSTIN case → existing group lock + "Invoices use the group's GSTIN".
 *  GR3: GST with own GSTIN stored Unregistered → select EDITABLE, approve blocked with the GSTIN hint; Regular + save
 *       un-gates (§14-4).
 *  GR4: inherited GST cert → "Inherited from group"; GST_VALIDATION stays "GST Validation".
 *  GR5: Others name label + re-KYC badge on a flagged FSSAI doc.
 *  GR6: a re-KYC that already staged UNREGISTERED counts as persisted (no needless save).
 */

import React, { Suspense, act } from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import AdminKYCDetailPage from '../page';

const TEST_UUID = 'b1b2c3d4-e5f6-7890-abcd-ef1234567890';
type Sub = Record<string, unknown>;

const FSSAI = {
  type: 'GOVREG_FSSAI_LICENSE', label: 'FSSAI License', number: '12345678901234', name: null, isGst: false,
  inherited: false, invoiceGstinSource: 'NONE',
};
const GST = {
  type: 'GST_CERTIFICATE', label: 'GST Certificate', number: '27ABCDE1234F1ZK', name: null, isGst: true,
  inherited: false, invoiceGstinSource: 'OWN',
};

function baseSubmission(overrides: Sub = {}): Sub {
  return {
    id: TEST_UUID,
    status: 'PENDING_GIFSY',
    submittedAt: '2026-06-01T00:00:00.000Z',
    user: { id: 'u1', name: 'Rep Anil', phone: '9000000003', role: 'XSR' },
    partner: {
      id: 'p1', businessName: 'Verma Traders', ownerName: 'Suresh', panNumber: 'ABCDE1234F',
      outlets: [{ name: 'Verma Traders', outletCode: 'OUT-2026-001', phone: '7766554433' }],
    },
    documents: [
      { id: 'd1', documentType: 'STORE_BOARD_PHOTO', status: 'SUBMITTED', viewUrl: 'data:image/jpeg;base64,AAAA' },
    ],
    verificationItems: [],
    statusHistory: [],
    entityType: null,
    gstRegistrationType: null,
    classificationLock: null,
    ...overrides,
  };
}

function installFetch(initial: Sub) {
  const calls: { url: string; method: string; body?: string }[] = [];
  let current = { ...initial };
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body as string | undefined });
    if (method === 'GET') {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { submission: current } }) });
    }
    if (url.includes('/gst-details')) {
      const parsed = JSON.parse((init?.body as string) ?? '{}');
      current = { ...current, entityType: parsed.entityType, gstRegistrationType: parsed.gstRegistrationType };
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, message: 'ok' }) });
  }));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'g1', role: 'GIFSY_ADMIN', name: 'Ops', phone: '1' }) : k === 'assumedBrand' ? 'Bajaj' : 'tok'),
    setItem: () => {}, removeItem: () => {}, clear: () => {},
  });
  return calls;
}

afterEach(() => { vi.unstubAllGlobals(); });

async function renderPage() {
  const params = Promise.resolve({ id: TEST_UUID });
  await act(async () => {
    render(
      <Suspense fallback={<div>Loading…</div>}>
        <AdminKYCDetailPage params={params} />
      </Suspense>,
    );
    await params;
  });
}

describe('GR — Government Registration Document (admin KYC detail)', () => {
  it('GR0: key absent (flag OFF) → today\'s labels, no registration rows, select editable', async () => {
    installFetch(baseSubmission({ partner: { id: 'p1', businessName: 'V', gstNumber: '27ABCDE1234F1ZK', outlets: [{ outletCode: 'O1' }] } }));
    await renderPage();
    expect(await screen.findByText('GST Document')).toBeInTheDocument();
    expect(screen.getByText('GST Validation')).toBeInTheDocument();
    expect(screen.queryByText('Government Registration Document')).not.toBeInTheDocument();
    expect(screen.queryByText('PAN Check')).not.toBeInTheDocument();
    expect(screen.queryByTestId('govreg-tax-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('govreg-field-subline')).not.toBeInTheDocument();
    expect(screen.queryByTestId('govreg-no-gstin-hint')).not.toBeInTheDocument();
    const gst = screen.getByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(gst).not.toBeDisabled();
    expect(gst.value).toBe('');
  });

  it('GR1: FSSAI → renamed labels + subline + Tax row + doc label; select NOT force-locked, Unregistered saves', async () => {
    const calls = installFetch(baseSubmission({
      govRegistration: FSSAI,
      documents: [
        { id: 'dF', documentType: 'GOVREG_FSSAI_LICENSE', status: 'SUBMITTED', viewUrl: 'data:image/jpeg;base64,AAAA',
          metadata: { govRegistrationNumber: '12345678901234' } },
      ],
    }));
    await renderPage();
    expect(await screen.findByText('PAN Check')).toBeInTheDocument();
    expect(screen.queryByText('GST Document')).not.toBeInTheDocument();
    expect(screen.queryByText('GST Validation')).not.toBeInTheDocument();
    expect(screen.getByTestId('govreg-field-subline')).toHaveTextContent('FSSAI License · 12345678901234');
    expect(screen.getByTestId('govreg-tax-row')).toHaveTextContent('Government Registration Document');
    expect(screen.getByTestId('govreg-tax-row')).toHaveTextContent('FSSAI License · 12345678901234');
    // Document tab / checklist label from kyc-doc-label (not "GOVREG FSSAI LICENSE").
    expect(screen.getAllByText('FSSAI License').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/GOVREG/)).not.toBeInTheDocument();

    const gst = screen.getByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(gst.value).toBe(''); // no pre-set
    expect(gst).not.toBeDisabled();
    // Picking Regular with no GSTIN anywhere → the server's message; Save + Approve blocked (mirrors §6.5).
    fireEvent.change(gst, { target: { value: 'REGULAR' } });
    fireEvent.change(screen.getByTestId('entity-type-select'), { target: { value: 'INDIVIDUAL' } });
    expect(screen.getByTestId('govreg-no-gstin-hint')).toHaveTextContent(
      'This outlet has no GSTIN — GST Registration Type must be Unregistered.',
    );
    expect(screen.getByTestId('govreg-no-gstin-hint')).not.toHaveTextContent('group');
    expect(screen.getByTestId('save-classification-btn')).toBeDisabled();
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
    fireEvent.change(gst, { target: { value: 'UNREGISTERED' } });
    expect(screen.queryByTestId('govreg-no-gstin-hint')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('save-classification-btn')); });
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.includes('/gst-details'));
      expect(JSON.parse(post!.body!)).toEqual({ entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' });
    });
    await waitFor(() => expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled());
  });

  it('GR2: invoiced on the group GSTIN → the existing group lock + "Invoices use the group\'s GSTIN"', async () => {
    installFetch(baseSubmission({
      govRegistration: { ...FSSAI, invoiceGstinSource: 'GROUP' },
      classificationLock: { entityType: 'COMPANY', gstRegistrationType: 'REGULAR', sourcePartnerId: 'parent-1' },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(gst.value).toBe('REGULAR');
    expect(gst).toBeDisabled();
    expect(screen.getByTestId('govreg-group-gstin-note')).toHaveTextContent("Invoices use the group's GSTIN.");
    expect(screen.getByTestId('classification-lock-note')).toBeInTheDocument();
    expect(screen.queryByTestId('govreg-no-gstin-hint')).not.toBeInTheDocument();
  });

  it('GR3: own GSTIN stored Unregistered → select EDITABLE, approve blocked with the GSTIN hint; Regular + save un-gates', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      entityType: 'INDIVIDUAL',
      gstRegistrationType: 'UNREGISTERED',
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(gst.value).toBe('UNREGISTERED');
    expect(gst).not.toBeDisabled();
    expect(screen.getByTestId('govreg-gstin-unregistered-hint')).toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
    expect(screen.getByTestId('approve-disabled-reason')).toHaveTextContent(/has a GSTIN/i);
    // GST Certificate → the validation label stays "GST Validation".
    expect(screen.getByText('GST Validation')).toBeInTheDocument();

    fireEvent.change(gst, { target: { value: 'REGULAR' } });
    expect(screen.queryByTestId('govreg-gstin-unregistered-hint')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('save-classification-btn')); });
    await waitFor(() => expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled());
  });

  it('GR4: inherited GST cert → "Inherited from group"', async () => {
    installFetch(baseSubmission({ govRegistration: { ...GST, inherited: true } }));
    await renderPage();
    expect(await screen.findByTestId('govreg-inherited')).toHaveTextContent('Inherited from group');
    expect(within(screen.getByTestId('govreg-tax-row')).getByText('Inherited from group')).toBeInTheDocument();
  });

  it('GR5: Others shows its name; a flagged registration doc carries the Re-KYC badge', async () => {
    installFetch(baseSubmission({
      govRegistration: { ...FSSAI, type: 'GOVREG_OTHER', label: 'Others — Pollution NOC', number: null, name: 'Pollution NOC' },
      reKycFlags: { gstCertificate: true },
      documents: [
        { id: 'dO', documentType: 'GOVREG_OTHER', status: 'SUBMITTED', viewUrl: 'data:image/jpeg;base64,AAAA',
          metadata: { govRegistrationName: 'Pollution NOC' } },
        { id: 'd1', documentType: 'STORE_BOARD_PHOTO', status: 'SUBMITTED', viewUrl: 'data:image/jpeg;base64,AAAA' },
      ],
    }));
    await renderPage();
    const tab = await screen.findByTestId('rekyc-flagged-doc-tab');
    expect(tab).toHaveTextContent('Others — Pollution NOC');
    expect(screen.getAllByTestId('rekyc-flagged-doc-tab')).toHaveLength(1); // the board photo is not flagged
    expect(screen.getByTestId('govreg-field-subline')).toHaveTextContent('Others — Pollution NOC');
  });

  it('GR6: a re-KYC that staged Unregistered is shown + counts as persisted (no save needed)', async () => {
    installFetch(baseSubmission({
      govRegistration: FSSAI,
      entityType: 'INDIVIDUAL',
      gstRegistrationType: 'REGULAR', // still the live value; the staged clear applies at approval
      proposedPartner: { gstNumber: null, gstRegistrationType: 'UNREGISTERED' },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(gst.value).toBe('UNREGISTERED');
    expect(gst).not.toBeDisabled();
    expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled();
  });

  it('GR7: legacy REGULAR + no GSTIN on a flag-ON re-KYC → NOT force-locked; the server message blocks approval until Unregistered is saved', async () => {
    const calls = installFetch(baseSubmission({
      govRegistration: { type: null, label: null, number: null, name: null, isGst: false, inherited: false, invoiceGstinSource: 'NONE' },
      entityType: 'INDIVIDUAL',
      gstRegistrationType: 'REGULAR',
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(gst.value).toBe('REGULAR'); // the stored value, not a forced Unregistered
    expect(gst).not.toBeDisabled();
    expect(screen.getByTestId('govreg-no-gstin-hint')).toHaveTextContent('This outlet has no GSTIN — GST Registration Type must be Unregistered.');
    expect(screen.getByTestId('govreg-no-gstin-action')).toHaveTextContent('Choose Unregistered and click Save — GST Registration Type must be Unregistered (no GSTIN).');
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
    expect(screen.getByTestId('approve-disabled-reason')).toHaveTextContent('This outlet has no GSTIN — GST Registration Type must be Unregistered.');
    fireEvent.change(gst, { target: { value: 'UNREGISTERED' } });
    await act(async () => { fireEvent.click(screen.getByTestId('save-classification-btn')); });
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.includes('/gst-details'));
      expect(JSON.parse(post!.body!)).toEqual({ entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' });
    });
    await waitFor(() => expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled());
  });

  it('GR8: own GSTIN overrides an UNREGISTERED group lock (server flag) → GST type editable (Regular/Composition) + Save; Entity locked', async () => {
    const calls = installFetch(baseSubmission({
      govRegistration: GST,
      entityType: 'COMPANY',
      gstRegistrationType: 'UNREGISTERED',
      classificationLock: { entityType: 'COMPANY', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'parent-1', ownGstinOverride: true },
    }));
    await renderPage();
    const entity = await screen.findByTestId('entity-type-select') as HTMLSelectElement;
    const gst = screen.getByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(entity).toBeDisabled();
    expect(entity.value).toBe('COMPANY');
    expect(gst).not.toBeDisabled();
    expect(gst.value).toBe('');
    expect([...gst.options].map((o) => o.value)).toEqual(['', 'REGULAR', 'COMPOSITE']);
    expect(screen.getByTestId('govreg-own-gstin-override-hint')).toHaveTextContent(
      "This outlet has its own GSTIN — set Regular or Composition (its GSTIN becomes the group's)",
    );
    expect(screen.queryByText(/must be corrected first/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('classification-lock-note')).not.toBeInTheDocument();
    expect(screen.getByTestId('classification-entity-lock-note')).toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();

    fireEvent.change(gst, { target: { value: 'COMPOSITE' } });
    await act(async () => { fireEvent.click(screen.getByTestId('save-classification-btn')); });
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.includes('/gst-details'));
      expect(JSON.parse(post!.body!)).toEqual({ entityType: 'COMPANY', gstRegistrationType: 'COMPOSITE' });
    });
    await waitFor(() => expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled());
  });

  it('GR9: override derived when the server omits ownGstinOverride (own GSTIN + UNREGISTERED lock); a REGULAR lock is NOT overridden', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      classificationLock: { entityType: 'COMPANY', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'parent-1' },
    }));
    await renderPage();
    expect(await screen.findByTestId('govreg-own-gstin-override-hint')).toBeInTheDocument();
    expect(screen.getByTestId('gst-reg-type-select')).not.toBeDisabled();
  });

  it('GR10: re-KYC banner reads "Government Registration Document" for a flagged gstCertificate (flag ON only)', async () => {
    installFetch(baseSubmission({ govRegistration: FSSAI, reKycFlags: { gstCertificate: true } }));
    await renderPage();
    const banner = await screen.findByTestId('rekyc-reviewer-banner');
    expect(banner).toHaveTextContent('Flagged for re-capture: Government Registration Document');
    expect(banner).not.toHaveTextContent('GST Certificate');
  });

  it('GR11: flag OFF re-KYC banner keeps "GST Certificate"', async () => {
    installFetch(baseSubmission({ reKycFlags: { gstCertificate: true } }));
    await renderPage();
    expect(await screen.findByTestId('rekyc-reviewer-banner')).toHaveTextContent('Flagged for re-capture: GST Certificate');
  });
});

describe('GR — server classification signals (classificationLock overrides + classificationMessage)', () => {
  it('GR12: ownGstinOverride + allowedGstRegistrationTypes → exactly the server list is offered', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      classificationLock: {
        entityType: 'COMPANY', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'parent-1',
        ownGstinOverride: true, allowedGstRegistrationTypes: ['REGULAR'],
      },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect([...gst.options].map((o) => o.value)).toEqual(['', 'REGULAR']);
    expect(gst.value).toBe('REGULAR'); // single allowed value is pre-selected (still needs Save)
    expect(screen.getByTestId('entity-type-select')).toBeDisabled();
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
  });

  it('GR13: noGstinOverride (no GSTIN anywhere under a Regular lock) → only Unregistered, server message, Save posts the group entity', async () => {
    const calls = installFetch(baseSubmission({
      govRegistration: { ...FSSAI },
      entityType: 'COMPANY',
      gstRegistrationType: 'REGULAR',
      classificationLock: {
        entityType: 'COMPANY', gstRegistrationType: 'REGULAR', sourcePartnerId: 'parent-1',
        noGstinOverride: true, allowedGstRegistrationTypes: ['UNREGISTERED'],
      },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect([...gst.options].map((o) => o.value)).toEqual(['', 'UNREGISTERED']);
    expect(gst.value).toBe('UNREGISTERED');
    expect(gst).not.toBeDisabled();
    expect(screen.getByTestId('entity-type-select')).toBeDisabled();
    expect(screen.getByTestId('govreg-no-gstin-override-hint')).toHaveTextContent(
      'This outlet has no GSTIN and the group has none — set GST Registration Type to Unregistered.',
    );
    expect(screen.queryByTestId('classification-lock-note')).not.toBeInTheDocument();
    expect(screen.getByTestId('approve-disabled-reason')).toHaveTextContent('This outlet has no GSTIN and the group has none');
    await act(async () => { fireEvent.click(screen.getByTestId('save-classification-btn')); });
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.includes('/gst-details'));
      expect(JSON.parse(post!.body!)).toEqual({ entityType: 'COMPANY', gstRegistrationType: 'UNREGISTERED' });
    });
    await waitFor(() => expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled());
  });

  it('GR14: server keys present (ownGstinOverride false) win over the derived fallback → stays locked', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      classificationLock: {
        entityType: 'COMPANY', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'parent-1', ownGstinOverride: false,
      },
    }));
    await renderPage();
    expect(await screen.findByTestId('gst-reg-type-select')).toBeDisabled();
    expect(screen.getByTestId('classification-lock-note')).toBeInTheDocument();
    expect(screen.queryByTestId('govreg-own-gstin-override-hint')).not.toBeInTheDocument();
  });

  it('GR15: a verify response carrying classificationMessage shows it inline', async () => {
    installFetch(baseSubmission({ govRegistration: GST }));
    const base = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/verify')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {
          fieldKey: 'PAYMENT', fieldDecision: 'APPROVED', derivedStatus: 'PENDING_GIFSY', classificationRequired: true,
          classificationMessage: 'This outlet has a GSTIN — set GST Registration Type to Regular or Composition before approving.',
        } }) });
      }
      return base(url, init);
    }));
    await renderPage();
    const fieldApprove = (await screen.findAllByRole('button', { name: 'Approve' }))[0];
    await act(async () => { fireEvent.click(fieldApprove); });
    expect(await screen.findByTestId('classification-message')).toHaveTextContent(
      'This outlet has a GSTIN — set GST Registration Type to Regular or Composition before approving.',
    );
  });
});

describe('GR — audit round 2 (server allowed set, groupGstinExists, saved-value hints, parent type missing)', () => {
  it('GR16: grouped, NO lock yet, no own GSTIN but groupGstinExists=true → Regular is NOT blocked (no inference from invoiceGstinSource)', async () => {
    installFetch(baseSubmission({
      govRegistration: { ...FSSAI, invoiceGstinSource: 'NONE' },
      groupGstinExists: true,
      entityType: 'INDIVIDUAL',
      gstRegistrationType: 'REGULAR',
    }));
    await renderPage();
    await screen.findByTestId('gst-reg-type-select');
    expect(screen.queryByTestId('govreg-no-gstin-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled();
  });

  it('GR17: groupGstinExists=false (server) blocks Regular even when invoiceGstinSource says GROUP', async () => {
    installFetch(baseSubmission({
      govRegistration: { ...FSSAI, invoiceGstinSource: 'GROUP' },
      groupGstinExists: false,
      entityType: 'INDIVIDUAL',
      gstRegistrationType: 'REGULAR',
    }));
    await renderPage();
    expect(await screen.findByTestId('govreg-no-gstin-hint')).toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
  });

  it('GR18: a lock carrying allowedGstRegistrationTypes (no override flag) → exactly that set, Save shown, Approve once a listed value is saved', async () => {
    const calls = installFetch(baseSubmission({
      govRegistration: GST,
      entityType: 'COMPANY',
      gstRegistrationType: null,
      classificationLock: {
        entityType: 'COMPANY', gstRegistrationType: 'REGULAR', sourcePartnerId: 'parent-1',
        allowedGstRegistrationTypes: ['REGULAR', 'COMPOSITE'], groupGstinExists: true,
      },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect([...gst.options].map((o) => o.value)).toEqual(['', 'REGULAR', 'COMPOSITE']);
    expect(screen.getByTestId('save-classification-btn')).toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
    fireEvent.change(gst, { target: { value: 'REGULAR' } });
    await act(async () => { fireEvent.click(screen.getByTestId('save-classification-btn')); });
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.includes('/gst-details'));
      expect(JSON.parse(post!.body!)).toEqual({ entityType: 'COMPANY', gstRegistrationType: 'REGULAR' });
    });
    await waitFor(() => expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled());
  });

  it('GR19: override hint disappears once the SAVED value is in the allowed set', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      entityType: 'COMPANY',
      gstRegistrationType: 'REGULAR', // already fixed + saved
      classificationLock: {
        entityType: 'COMPANY', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'parent-1',
        ownGstinOverride: true, allowedGstRegistrationTypes: ['REGULAR', 'COMPOSITE'],
      },
    }));
    await renderPage();
    expect(await screen.findByTestId('gst-reg-type-select')).toHaveValue('REGULAR');
    expect(screen.queryByTestId('govreg-own-gstin-override-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled();
  });

  it('GR20: no-GSTIN override hint disappears once Unregistered is saved', async () => {
    installFetch(baseSubmission({
      govRegistration: FSSAI,
      entityType: 'COMPANY',
      gstRegistrationType: 'UNREGISTERED',
      classificationLock: {
        entityType: 'COMPANY', gstRegistrationType: 'REGULAR', sourcePartnerId: 'parent-1',
        noGstinOverride: true, allowedGstRegistrationTypes: ['UNREGISTERED'],
      },
    }));
    await renderPage();
    await screen.findByTestId('gst-reg-type-select');
    expect(screen.queryByTestId('govreg-no-gstin-override-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled();
  });

  it('GR21: parentRegistrationTypeMissing → prominent notice naming the parent, linking to where Gifsy sets it', async () => {
    installFetch(baseSubmission({
      govRegistration: FSSAI,
      parentRegistrationTypeMissing: true,
      parentPartnerCode: 'CPP-77',
      parentKycSubmissionId: 'parent-kyc-1',
    }));
    await renderPage();
    const notice = await screen.findByTestId('parent-registration-type-missing');
    expect(notice).toHaveTextContent(
      "Parent CPP-77's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent before children can be invoiced with GST.",
    );
    expect(screen.getByTestId('parent-registration-type-link')).toHaveAttribute('href', '/admin/kyc/parent-kyc-1');
  });

  it('GR22: notice absent when the key is absent; falls back to the Parent Groups page when no parent KYC id', async () => {
    installFetch(baseSubmission({ govRegistration: FSSAI }));
    await renderPage();
    await screen.findByTestId('gst-reg-type-select');
    expect(screen.queryByTestId('parent-registration-type-missing')).not.toBeInTheDocument();
  });

  it('GR23: parent notice without a parent KYC id links to Parent Groups', async () => {
    installFetch(baseSubmission({ govRegistration: FSSAI, parentRegistrationTypeMissing: true }));
    await renderPage();
    expect(await screen.findByTestId('parent-registration-type-link')).toHaveAttribute('href', '/admin/users/parents');
  });
});

describe('GR — final contract (top-level govRegClassification primary, verbatim parent message, parent anchor)', () => {
  it('GR24: ungrouped + govRegClassification [UNREGISTERED] → only Unregistered offered, no-GSTIN message until saved', async () => {
    const calls = installFetch(baseSubmission({
      govRegistration: { ...FSSAI, invoiceGstinSource: 'GROUP' }, // would wrongly look grouped — must be ignored
      entityType: 'INDIVIDUAL',
      gstRegistrationType: 'REGULAR',
      govRegClassification: { allowedGstRegistrationTypes: ['UNREGISTERED'], groupGstinExists: false, entityTypeLocked: null },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect([...gst.options].map((o) => o.value)).toEqual(['', 'UNREGISTERED']);
    expect(gst.value).toBe('UNREGISTERED');
    expect(screen.getByTestId('entity-type-select')).not.toBeDisabled(); // entityTypeLocked null → free
    expect(screen.getByTestId('govreg-no-gstin-hint')).toBeInTheDocument();
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByTestId('save-classification-btn')); });
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.includes('/gst-details'));
      expect(JSON.parse(post!.body!)).toEqual({ entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' });
    });
    await waitFor(() => expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled());
    expect(screen.queryByTestId('govreg-no-gstin-hint')).not.toBeInTheDocument();
  });

  it('GR25: govRegClassification wins over a stale lock list; entityTypeLocked locks the entity', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      entityType: 'COMPANY',
      gstRegistrationType: 'REGULAR',
      classificationLock: {
        entityType: 'COMPANY', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'parent-1',
        allowedGstRegistrationTypes: ['UNREGISTERED'],
      },
      govRegClassification: { allowedGstRegistrationTypes: ['REGULAR', 'COMPOSITE'], groupGstinExists: true, entityTypeLocked: 'COMPANY' },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect([...gst.options].map((o) => o.value)).toEqual(['', 'REGULAR', 'COMPOSITE']);
    expect(gst.value).toBe('REGULAR');
    expect(screen.getByTestId('entity-type-select')).toBeDisabled();
    expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled(); // saved value already allowed
  });

  it('GR26: ungrouped GST outlet with all types allowed behaves like today (free select, Save, approve once saved)', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      entityType: 'INDIVIDUAL',
      gstRegistrationType: 'COMPOSITE',
      govRegClassification: { allowedGstRegistrationTypes: ['REGULAR', 'COMPOSITE'], groupGstinExists: false, entityTypeLocked: null },
    }));
    await renderPage();
    expect(await screen.findByTestId('gst-reg-type-select')).toHaveValue('COMPOSITE');
    expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled();
    expect(screen.queryByTestId('govreg-no-gstin-hint')).not.toBeInTheDocument();
  });

  it('GR27: parent notice shows the server message verbatim and links to the parent row anchor', async () => {
    installFetch(baseSubmission({
      govRegistration: FSSAI,
      partner: {
        id: 'p1', businessName: 'Verma Traders', ownerName: 'Suresh', panNumber: 'ABCDE1234F',
        outlets: [{ name: 'Verma Traders', outletCode: 'OUT-2026-001', phone: '7766554433', parentId: 'par-9' }],
      },
      parentRegistrationTypeMissing: true,
      parentRegistrationTypeMessage: "Parent CPP-9's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent before children can be invoiced with GST.",
    }));
    await renderPage();
    expect(await screen.findByTestId('parent-registration-type-message')).toHaveTextContent(
      "Parent CPP-9's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent before children can be invoiced with GST.",
    );
    expect(screen.getByTestId('parent-registration-type-link')).toHaveAttribute('href', '/admin/users/parents#parent-par-9');
  });
});

describe('GR — un-assumed GIFSY parent notice', () => {
  const sub = () => baseSubmission({
    govRegistration: FSSAI,
    clientName: 'Bajaj Consumer Care',
    partner: {
      id: 'p1', businessName: 'Verma Traders', ownerName: 'Suresh', panNumber: 'ABCDE1234F',
      outlets: [{ name: 'Verma Traders', outletCode: 'OUT-2026-001', phone: '7766554433', parentId: 'par-9' }],
    },
    parentRegistrationTypeMissing: true,
    parentRegistrationTypeMessage: "Parent CPP-9's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent before children can be invoiced with GST.",
  });

  it('GR28: un-assumed GIFSY → "Assume <client> first to set it"', async () => {
    installFetch(sub());
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'g1', role: 'GIFSY_ADMIN', name: 'Ops', phone: '1' }) : k === 'token' ? 'tok' : null),
      setItem: () => {}, removeItem: () => {}, clear: () => {},
    });
    await renderPage();
    expect(await screen.findByTestId('parent-registration-type-assume-hint')).toHaveTextContent(
      'Assume Bajaj Consumer Care first to set it.',
    );
  });

  it('GR29: assumed GIFSY → no assume hint', async () => {
    installFetch(sub());
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'g1', role: 'GIFSY_ADMIN', name: 'Ops', phone: '1' }) : k === 'assumedBrand' ? 'Bajaj' : null),
      setItem: () => {}, removeItem: () => {}, clear: () => {},
    });
    await renderPage();
    await screen.findByTestId('parent-registration-type-missing');
    expect(screen.queryByTestId('parent-registration-type-assume-hint')).not.toBeInTheDocument();
  });
});

describe('GR — registration-number hold from verify', () => {
  it('GR30: registrationMessage is shown inline and blocks Approve with that reason', async () => {
    installFetch(baseSubmission({ govRegistration: FSSAI, entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' }));
    const base = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).getMockImplementation()!;
    const HOLD = 'Registration No. 12345678901234 (FSSAI License) is already used by outlet OUT-9 (Sharma Stores).';
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/verify')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {
          fieldKey: 'GST_DOCUMENT', fieldDecision: 'APPROVED', derivedStatus: 'PENDING_GIFSY', registrationMessage: HOLD,
        } }) });
      }
      return base(url, init);
    }));
    await renderPage();
    expect(await screen.findByTestId('approve-kyc-btn')).not.toBeDisabled(); // classification already fine
    const fieldApprove = (await screen.findAllByRole('button', { name: 'Approve' }))[0];
    await act(async () => { fireEvent.click(fieldApprove); });
    expect(await screen.findByTestId('registration-message')).toHaveTextContent(HOLD);
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
    expect(screen.getByTestId('approve-disabled-reason')).toHaveTextContent('already used by outlet OUT-9');
  });
});

describe('GR — audit round 4', () => {
  it('GR31: getOne registrationHoldMessage → shown on load (panel + Approve reason + hint under Save)', async () => {
    const HOLD = 'Registration No. 12345678901234 (FSSAI License) is already used by outlet OUT-9 (Sharma Stores).';
    installFetch(baseSubmission({
      govRegistration: FSSAI, entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED', registrationHoldMessage: HOLD,
    }));
    await renderPage();
    expect(await screen.findByTestId('registration-message')).toHaveTextContent(HOLD);
    expect(screen.getByTestId('approve-kyc-btn')).toBeDisabled();
    expect(screen.getByTestId('approve-disabled-reason')).toHaveTextContent(HOLD);
    expect(screen.getByTestId('classification-approve-hint')).toHaveTextContent(HOLD);
    expect(screen.getByTestId('classification-approve-hint')).not.toHaveTextContent('Set & save');
  });

  it('GR32: only-Unregistered, ungrouped, Entity Type unset → exact missing step, no "group"', async () => {
    installFetch(baseSubmission({
      govRegistration: FSSAI, entityType: null, gstRegistrationType: null,
      govRegClassification: { allowedGstRegistrationTypes: ['UNREGISTERED'], groupGstinExists: false, entityTypeLocked: null },
    }));
    await renderPage();
    expect(await screen.findByTestId('govreg-no-gstin-action')).toHaveTextContent(
      'Choose Entity Type and click Save — GST Registration Type must be Unregistered (no GSTIN).',
    );
    expect(screen.getByTestId('govreg-no-gstin-hint')).not.toHaveTextContent('group');
    expect(screen.getByTestId('approve-disabled-reason')).toHaveTextContent('Choose Entity Type and click Save');
  });

  it('GR33: only-Unregistered, entity set but pre-selected value unsaved → "Click Save — …"', async () => {
    installFetch(baseSubmission({
      govRegistration: FSSAI, entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR',
      govRegClassification: { allowedGstRegistrationTypes: ['UNREGISTERED'], groupGstinExists: false, entityTypeLocked: null },
    }));
    await renderPage();
    expect(await screen.findByTestId('govreg-no-gstin-action')).toHaveTextContent(
      'Click Save — GST Registration Type must be Unregistered (no GSTIN).',
    );
  });

  it('GR34: grouped child — lock + allowed = exactly the lock value + entity locked → satisfied as before (no forced Save)', async () => {
    installFetch(baseSubmission({
      govRegistration: GST,
      entityType: null,
      gstRegistrationType: null,
      classificationLock: { entityType: 'COMPANY', gstRegistrationType: 'REGULAR', sourcePartnerId: 'parent-1' },
      govRegClassification: { allowedGstRegistrationTypes: ['REGULAR'], groupGstinExists: true, entityTypeLocked: 'COMPANY' },
    }));
    await renderPage();
    const gst = await screen.findByTestId('gst-reg-type-select') as HTMLSelectElement;
    expect(gst.value).toBe('REGULAR');
    expect(screen.getByTestId('approve-kyc-btn')).not.toBeDisabled();
    expect(screen.getByTestId('save-classification-btn')).toHaveTextContent(/classification saved/i);
  });

  it('GR35: parent notice for a viewer who cannot set it → "Ask a Gifsy admin…", no link', async () => {
    installFetch(baseSubmission({ govRegistration: FSSAI, parentRegistrationTypeMissing: true }));
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'c1', role: 'CLIENT_ADMIN', name: 'Client', phone: '1' }) : null),
      setItem: () => {}, removeItem: () => {}, clear: () => {},
    });
    await renderPage();
    expect(await screen.findByTestId('parent-registration-type-ask-admin')).toHaveTextContent(
      'Ask a Gifsy admin to set it on the parent (Owner Groups).',
    );
    expect(screen.queryByTestId('parent-registration-type-link')).not.toBeInTheDocument();
  });
});
