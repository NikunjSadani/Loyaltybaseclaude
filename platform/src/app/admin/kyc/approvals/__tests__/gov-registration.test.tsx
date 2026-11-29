/// <reference types="vitest/globals" />
/**
 * GRQ — Government Registration Document on the GIFSY review queue (KYC-GOV-REGISTRATION-DESIGN.md §8.2). The review
 * queue carries `govRegistration` PER ROW (by that row's tenant flag); a row without it renders exactly as before.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({ has: () => true, loading: false }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

import KycApprovalsPage from '../page';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const LOAD = { timeout: 15_000 };

function entry(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    submissionId: id, clientId: 'bajaj', outletCode: `OC-${id}`, outletName: name, ownerName: 'Owner',
    mobile: '9000000000', partnerClass: 'RLP', gstNumber: '', panNumber: 'ABCDE1234F', address: 'A', city: 'C',
    state: 'S', pincode: '400001', paymentMode: 'upi', upiId: 'x@okaxis',
    documents: { gstCertificateUrl: 'https://signed/reg.pdf' },
    fields: {
      GST_VALIDATION: { decision: 'REJECTED', remark: 'PAN mismatch' },
      GST_DOCUMENT: { decision: 'REJECTED', remark: 'blurry' },
      PAYMENT: { decision: 'APPROVED' }, ADDRESS: { decision: 'APPROVED' }, ADDRESS_DOCUMENT: { decision: 'APPROVED' },
      BOARD_PHOTO: { decision: 'APPROVED' }, OWNER_PHOTO: { decision: 'APPROVED' },
    },
    ...extra,
  };
}

function stubQueue(entries: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/kyc/review-queue')) return json({ success: true, data: { entries } });
    return json({ success: true, data: [] });
  }));
}

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => vi.unstubAllGlobals());

describe('GRQ — review queue Government Registration Document', { timeout: 30_000 }, () => {
  it('GRQ1: a flag-ON row → renamed field labels, subline, document label, completion list', async () => {
    stubQueue([entry('s1', 'FSSAI Stores', {
      govRegistration: {
        type: 'GOVREG_FSSAI_LICENSE', label: 'FSSAI License', number: '12345678901234', name: null, isGst: false,
        inherited: false, invoiceGstinSource: 'NONE',
      },
    })]);
    render(<KycApprovalsPage />);
    await screen.findAllByText('FSSAI Stores', undefined, LOAD);
    expect(await screen.findByText('PAN Check')).toBeInTheDocument();
    expect(screen.getAllByText('Government Registration Document').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('GST Document')).toBeNull();
    expect(screen.queryByText('GST Validation')).toBeNull();
    expect(screen.getByTestId('govreg-field-subline')).toHaveTextContent('FSSAI License · 12345678901234');
    expect(screen.getByText('FSSAI License ↗')).toBeInTheDocument(); // the document tile (PDF)
    expect(screen.getByText('PAN Check, Government Registration Document')).toBeInTheDocument();
  });

  it('GRQ2: a row WITHOUT the key (flag-OFF tenant, e.g. Deoleo) → today\'s labels', async () => {
    stubQueue([entry('s2', 'Deoleo Stores', { clientId: 'deoleo' })]);
    render(<KycApprovalsPage />);
    await screen.findAllByText('Deoleo Stores', undefined, LOAD);
    expect(await screen.findByText('GST Document')).toBeInTheDocument();
    expect(screen.getByText('GST Validation')).toBeInTheDocument();
    expect(screen.getByText('GST Certificate ↗')).toBeInTheDocument();
    expect(screen.getByText('GST Validation, GST Document')).toBeInTheDocument();
    expect(screen.queryByText('PAN Check')).toBeNull();
    expect(screen.queryByTestId('govreg-field-subline')).toBeNull();
  });

  it('GRQ3: a flag-ON GST row keeps "GST Validation" (the PAN check is the GSTIN check)', async () => {
    stubQueue([entry('s3', 'GST Stores', {
      govRegistration: {
        type: 'GST_CERTIFICATE', label: 'GST Certificate', number: '27ABCDE1234F1ZK', name: null, isGst: true,
        inherited: true, invoiceGstinSource: 'OWN',
      },
    })]);
    render(<KycApprovalsPage />);
    await screen.findAllByText('GST Stores', undefined, LOAD);
    expect(await screen.findByText('GST Validation')).toBeInTheDocument();
    expect(screen.getByTestId('govreg-field-subline')).toHaveTextContent('GST Certificate · 27ABCDE1234F1ZK');
    expect(screen.getByTestId('govreg-field-subline')).toHaveTextContent('Inherited from group');
  });
});

describe('GRQ — held approvals (verify response)', { timeout: 30_000 }, () => {
  const allApprovedBut = (key: string) => {
    const f: Record<string, { decision: string }> = {
      PAYMENT: { decision: 'APPROVED' }, GST_VALIDATION: { decision: 'APPROVED' }, GST_DOCUMENT: { decision: 'APPROVED' },
      ADDRESS: { decision: 'APPROVED' }, ADDRESS_DOCUMENT: { decision: 'APPROVED' }, BOARD_PHOTO: { decision: 'APPROVED' },
      OWNER_PHOTO: { decision: 'APPROVED' },
    };
    f[key] = { decision: 'PENDING' };
    return f;
  };
  function stubVerify(data: Record<string, unknown>) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/kyc/review-queue')) {
        return json({ success: true, data: { entries: [entry('s9', 'Held Stores', { fields: allApprovedBut('OWNER_PHOTO') })] } });
      }
      if (url.includes('/verify')) {
        return json({ success: true, data: { submissionId: 's9', fieldKey: 'OWNER_PHOTO', fieldDecision: 'APPROVED', derivedStatus: 'PENDING_GIFSY', approvedCount: 7, rejectedFields: [], outcome: 'recorded', ...data } });
      }
      return json({ success: true, data: [] });
    }));
  }
  const approveOwnerPhoto = async () => {
    await screen.findAllByText('Held Stores', undefined, LOAD);
    const buttons = await screen.findAllByRole('button', { name: /^Approve$/ });
    fireEvent.click(buttons[buttons.length - 1]); // OWNER_PHOTO is the last field
  };

  it('GRQ4: registrationMessage → "Not approved yet: <message>", never "credentials created"', async () => {
    stubVerify({ registrationMessage: 'Registration No. X is already used by outlet OUT-9 (Sharma Stores).' });
    render(<KycApprovalsPage />);
    await approveOwnerPhoto();
    expect(await screen.findByTestId('completion-held')).toHaveTextContent(
      'Not approved yet: Registration No. X is already used by outlet OUT-9 (Sharma Stores).',
    );
    expect(screen.queryByText(/credentials created/i)).toBeNull();
  });

  it('GRQ5: classificationRequired without a message → generic held text', async () => {
    stubVerify({ classificationRequired: true });
    render(<KycApprovalsPage />);
    await approveOwnerPhoto();
    expect(await screen.findByTestId('completion-held')).toHaveTextContent(
      'Not approved yet: set & save Entity Type and GST Registration Type on the KYC detail page.',
    );
  });

  it('GRQ6: classificationMessage is shown', async () => {
    stubVerify({ classificationRequired: true, classificationMessage: 'This outlet has a GSTIN — set GST Registration Type to Regular or Composition before approving.' });
    render(<KycApprovalsPage />);
    await approveOwnerPhoto();
    expect(await screen.findByTestId('completion-held')).toHaveTextContent('Not approved yet: This outlet has a GSTIN');
  });

  it('GRQ7: no hold → the existing "All fields approved" banner', async () => {
    stubVerify({ derivedStatus: 'APPROVED', outcome: 'approved' });
    render(<KycApprovalsPage />);
    await approveOwnerPhoto();
    expect(await screen.findByText(/All fields approved/)).toBeInTheDocument();
    expect(screen.queryByTestId('completion-held')).toBeNull();
  });
});

describe('GRQ — reload path (PENDING_GIFSY rows are held by definition)', { timeout: 30_000 }, () => {
  const allApproved = {
    PAYMENT: { decision: 'APPROVED' }, GST_VALIDATION: { decision: 'APPROVED' }, GST_DOCUMENT: { decision: 'APPROVED' },
    ADDRESS: { decision: 'APPROVED' }, ADDRESS_DOCUMENT: { decision: 'APPROVED' }, BOARD_PHOTO: { decision: 'APPROVED' },
    OWNER_PHOTO: { decision: 'APPROVED' },
  };

  it('GRQ8: a row LOADED with every field approved → amber held banner linking to the detail page, never "credentials created"', async () => {
    stubQueue([entry('s7', 'Loaded Stores', { fields: allApproved })]);
    render(<KycApprovalsPage />);
    const held = await screen.findByTestId('completion-held', undefined, LOAD);
    expect(held).toHaveTextContent('Not approved yet — open the KYC detail page to see why');
    expect(held.querySelector('a')).toHaveAttribute('href', '/admin/kyc/s7');
    expect(screen.queryByText(/All fields approved/)).toBeNull();
    expect(screen.queryByText(/credentials created/i)).toBeNull();
  });

  it('GRQ9: a loaded row carrying the queue hold message shows it', async () => {
    stubQueue([entry('s8', 'Clash Stores', {
      fields: allApproved,
      registrationHoldMessage: 'Registration No. X is already used by outlet OUT-9 (Sharma Stores).',
    })]);
    render(<KycApprovalsPage />);
    expect(await screen.findByTestId('completion-held', undefined, LOAD)).toHaveTextContent(
      'Not approved yet: Registration No. X is already used by outlet OUT-9 (Sharma Stores).',
    );
  });
});
