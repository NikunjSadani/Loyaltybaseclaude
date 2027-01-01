/// <reference types="vitest/globals" />
/**
 * Re-KYC highlight on the KYC detail surfaces.
 *
 * REKYC-SALES: the sales /sales/kyc/[id] page, given a submission that is APPROVED but
 *   carries admin per-field re-KYC flags (the bulk-upload case — status stays APPROVED),
 *   must (a) show the amber "Re-KYC requested" banner listing the flagged field label and
 *   remark, and (b) show the "Edit & Resubmit KYC" card (isReEntry now fires on flags, not
 *   status alone).
 *
 * REKYC-REVIEWER: the Gifsy KYCReviewer, given flaggedDocTypes, amber-badges the matching
 *   document tab + checklist row and renders the top re-KYC banner.
 */

import React, { Suspense, act } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import SalesKYCDetailPage from '../page';
import { KYCReviewer } from '@/components/admin/kyc-reviewer';
import { PAYOUT_MISSING_REVIEW_WARNING } from '@/lib/rekyc-fields';

/** APPROVED submission with an admin re-KYC flag set on the store-board photo + a remark. */
const REKYC_SUBMISSION = {
  id: 'kyc-1',
  status: 'APPROVED',
  submittedAt: '2026-06-01T00:00:00.000Z',
  rejectionReason: null,
  reKycFlags: { storeBoardPhoto: true, remarks: 'Board photo blurry — re-shoot the storefront' },
  user: { id: 'u1', name: 'Rep Anil', phone: '9000000003', role: 'XSR' },
  partner: {
    id: 'p1', businessName: 'Verma Traders', ownerName: 'Suresh',
    outlets: [{ id: 'o1', name: 'Verma Traders', outletCode: 'OUT-2026-001', phone: '7766554433' }],
  },
  documents: [
    { id: 'd1', documentType: 'STORE_BOARD_PHOTO', status: 'SUBMITTED', viewUrl: 'data:image/jpeg;base64,AAAA' },
  ],
  statusHistory: [],
};

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => { localStorage.clear(); localStorage.setItem('loyaltybase_sales_role', 'XSR'); });

describe('REKYC-SALES — sales KYC detail re-KYC banner + re-entry', () => {
  it('shows the amber re-KYC banner (flagged label + remark) and the Edit & Resubmit card for an APPROVED-but-flagged outlet', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { submission: REKYC_SUBMISSION } }),
    }));

    const params = Promise.resolve({ id: 'kyc-1' });
    await act(async () => {
      render(
        <Suspense fallback={<div>Loading…</div>}>
          <SalesKYCDetailPage params={params} />
        </Suspense>,
      );
      await params;
    });

    const banner = await screen.findByTestId('rekyc-banner');
    // Flagged field label (from REKYC_FIELDS: storeBoardPhoto → "Store Board Photo").
    expect(banner).toHaveTextContent('Store Board Photo');
    // Admin remark surfaced.
    expect(banner).toHaveTextContent('Board photo blurry');
    expect(banner).toHaveTextContent(/re-kyc requested/i);

    // isReEntry fires on the flag even though status is APPROVED → the resubmit card shows.
    const resubmit = await screen.findByRole('button', { name: /edit & resubmit kyc/i });
    expect(resubmit).toBeInTheDocument();
    expect(resubmit.closest('a')).toHaveAttribute('href', '/sales/kyc/new?outletId=o1');

    // Parity tweak: expand the collapsible Store Information section, then the flagged
    // store-board PHOTO thumbnail is amber-badged for the approver.
    fireEvent.click(screen.getByText(/store information/i));
    expect(await screen.findByTestId('rekyc-flagged-photo-thumb')).toBeInTheDocument();
  });

  it('a NEWER KYC of this outlet is waiting for approval (outletPendingKyc) → "Awaiting" notice, NO Edit & Resubmit', async () => {
    const sub = {
      ...REKYC_SUBMISSION,
      status: 'REJECTED',
      reKycFlags: null,
      outletPendingKyc: {
        kycId: 'kyc-2', status: 'PENDING_ASM_APPROVAL', submittedAt: '2026-12-12T06:00:00.000Z',
        submittedByName: 'Rep Anil', awaitingName: 'Anita Rao', awaitingRole: 'Area Sales Manager',
      },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { submission: sub } }),
    }));
    const params = Promise.resolve({ id: 'kyc-1' });
    await act(async () => {
      render(
        <Suspense fallback={<div>Loading…</div>}>
          <SalesKYCDetailPage params={params} />
        </Suspense>,
      );
      await params;
    });
    const notice = await screen.findByTestId('kyc-detail-pending-newer');
    expect(notice).toHaveTextContent(
      "This outlet's KYC is already submitted and waiting for approval by Anita Rao (Area Sales Manager) (submitted 12 Dec 2026 by Rep Anil).",
    );
    expect(screen.getByRole('button', { name: /view the pending submission/i }).closest('a')).toHaveAttribute('href', '/sales/kyc/kyc-2');
    expect(screen.queryByRole('button', { name: /edit & resubmit kyc/i })).toBeNull();
  });

  it('amber-badges a flagged non-photo document row ("Needs re-capture") for the approver', async () => {
    const sub = {
      ...REKYC_SUBMISSION,
      reKycFlags: { gstCertificate: true, remarks: 'GST certificate unreadable' },
      documents: [
        { id: 'd2', documentType: 'GST_CERTIFICATE', status: 'SUBMITTED', viewUrl: 'data:application/pdf;base64,JVBERi0=' },
      ],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { submission: sub } }),
    }));

    const params = Promise.resolve({ id: 'kyc-1' });
    await act(async () => {
      render(
        <Suspense fallback={<div>Loading…</div>}>
          <SalesKYCDetailPage params={params} />
        </Suspense>,
      );
      await params;
    });

    // Expand the collapsible Store Information section to reveal the document checklist.
    fireEvent.click(screen.getByText(/store information/i));
    const row = await screen.findByTestId('rekyc-flagged-doc-row');
    expect(row).toHaveTextContent('GST Certificate');
    expect(row).toHaveTextContent(/needs re-capture/i);
  });

  it('S2: tags what was captured where NOTHING was on file ("Newly captured — nothing was on file") for the approver', async () => {
    const sub = {
      ...REKYC_SUBMISSION,
      status: 'PENDING_ASM_APPROVAL',
      reKycFlags: { bankName: true },
      reKycNotOnFile: { fields: ['pincode'], docTypes: ['SHOP_ESTABLISHMENT'] },
      documents: [
        { id: 'd3', documentType: 'SHOP_ESTABLISHMENT', status: 'SUBMITTED', viewUrl: 'data:application/pdf;base64,JVBERi0=' },
      ],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { submission: sub } }),
    }));
    const params = Promise.resolve({ id: 'kyc-1' });
    await act(async () => {
      render(
        <Suspense fallback={<div>Loading…</div>}>
          <SalesKYCDetailPage params={params} />
        </Suspense>,
      );
      await params;
    });
    const banner = await screen.findByTestId('newly-captured-banner');
    expect(banner).toHaveTextContent('Newly captured — nothing was on file');
    expect(banner).toHaveTextContent('Pincode, Address proof');
    fireEvent.click(screen.getByText(/store information/i));
    expect(await screen.findByTestId('newly-captured-tag')).toHaveTextContent('Newly captured — nothing was on file');
  });

  it('no silent pass-through (2027-01-01): server payoutMissingAfterApproval → a loud "No payment details" warning; absent → none', async () => {
    const render1 = async (extra: Record<string, unknown>) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ success: true, data: { submission: { ...REKYC_SUBMISSION, status: 'PENDING_ASM_APPROVAL', ...extra } } }),
      }));
      const params = Promise.resolve({ id: 'kyc-1' });
      let utils: ReturnType<typeof render> | undefined;
      await act(async () => {
        utils = render(
          <Suspense fallback={<div>Loading…</div>}>
            <SalesKYCDetailPage params={params} />
          </Suspense>,
        );
        await params;
      });
      return utils!;
    };
    // live approver (canAct) → shown INSIDE the approve/reject card, with the owner's wording
    const a = await render1({ payoutMissingAfterApproval: true, canAct: true });
    const w = await screen.findByTestId('payout-missing-warning');
    expect(w).toHaveTextContent(
      'Approving leaves this outlet unable to receive payouts. Reject it and ask the rep to add bank or UPI in the remark.',
    );
    expect(w).toHaveTextContent(PAYOUT_MISSING_REVIEW_WARNING);
    expect(screen.getByRole('button', { name: /^approve$/i })).toBeInTheDocument(); // same card as Approve
    a.unmount();
    // not the live approver (e.g. the submitting rep / a viewer) → never shown, even if the key were present
    const b = await render1({ payoutMissingAfterApproval: true, canAct: false });
    expect((await screen.findAllByText('Verma Traders')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('payout-missing-warning')).toBeNull();
    b.unmount();
    await render1({ canAct: true });
    expect((await screen.findAllByText('Verma Traders')).length).toBeGreaterThan(0); // the detail rendered
    expect(screen.queryByTestId('payout-missing-warning')).toBeNull();
  });

  it('audit #6: server payoutNotOnFile → the "Re-KYC requested" banner adds "+ Payment details (Bank or UPI) — none on file, required"', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { submission: { ...REKYC_SUBMISSION, reKycFlags: { mobileNumber: true }, payoutNotOnFile: true } } }),
    }));
    const params = Promise.resolve({ id: 'kyc-1' });
    await act(async () => {
      render(
        <Suspense fallback={<div>Loading…</div>}>
          <SalesKYCDetailPage params={params} />
        </Suspense>,
      );
      await params;
    });
    expect(await screen.findByTestId('rekyc-payment-not-on-file-banner')).toHaveTextContent(
      '+ Payment details (Bank or UPI) — none on file, required',
    );
  });
});

describe('REKYC-REVIEWER — approveWarning beside the Approve action (audit #2)', () => {
  it('renders the warning right above Approve (Approve stays enabled, described by it); absent → nothing', () => {
    const docs = [{ id: 'd1', type: 'selfie', label: 'Owner Photo', url: 'data:image/jpeg;base64,AAAA', status: 'pending' as const }];
    const { unmount } = render(
      <KYCReviewer partnerId="p1" partnerName="V" documents={docs}
        onApprove={() => {}} onReject={() => {}} onRequestReupload={() => {}}
        approveWarning={PAYOUT_MISSING_REVIEW_WARNING} />,
    );
    expect(screen.getByTestId('approve-warning')).toHaveTextContent(PAYOUT_MISSING_REVIEW_WARNING);
    const btn = screen.getByTestId('approve-kyc-btn');
    expect(btn).not.toBeDisabled();
    expect(btn).toHaveAttribute('aria-describedby', 'approve-warning');
    unmount();
    render(<KYCReviewer partnerId="p1" partnerName="V" documents={docs} onApprove={() => {}} onReject={() => {}} onRequestReupload={() => {}} />);
    expect(screen.queryByTestId('approve-warning')).toBeNull();
  });
});

describe('REKYC-REVIEWER — KYCReviewer flagged-document highlight', () => {
  it('badges the flagged document tab + checklist row and shows the top banner', () => {
    render(
      <KYCReviewer
        partnerId="p1"
        partnerName="Verma Traders"
        documents={[
          { id: 'd1', type: 'store_board_photo', label: 'Store Board Photo', url: 'data:image/jpeg;base64,AAAA', status: 'pending' },
          { id: 'd2', type: 'pan_card', label: 'PAN Card', url: 'data:image/jpeg;base64,BBBB', status: 'pending' },
        ]}
        onApprove={() => {}}
        onReject={() => {}}
        onRequestReupload={() => {}}
        flaggedDocTypes={['STORE_BOARD_PHOTO']}
        flaggedLabels={['Store Board Photo']}
        reKycRemarks="Board photo blurry — re-shoot the storefront"
      />
    );

    // Top banner lists the flagged label + remark.
    const banner = screen.getByTestId('rekyc-reviewer-banner');
    expect(banner).toHaveTextContent('Store Board Photo');
    expect(banner).toHaveTextContent('Board photo blurry');

    // Exactly the flagged doc (STORE_BOARD_PHOTO) is badged — case-insensitive vs doc.type.
    expect(screen.getByTestId('rekyc-flagged-doc-tab')).toHaveTextContent('Store Board Photo');
    expect(screen.getByTestId('rekyc-flagged-checklist-row')).toHaveTextContent('Store Board Photo');
  });

  it('renders no re-KYC banner or badges when no flags are passed (props optional)', () => {
    render(
      <KYCReviewer
        partnerId="p1"
        partnerName="Verma Traders"
        documents={[
          { id: 'd1', type: 'pan_card', label: 'PAN Card', url: 'data:image/jpeg;base64,BBBB', status: 'pending' },
        ]}
        onApprove={() => {}}
        onReject={() => {}}
        onRequestReupload={() => {}}
      />
    );
    expect(screen.queryByTestId('rekyc-reviewer-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('rekyc-flagged-doc-tab')).not.toBeInTheDocument();
  });
});
