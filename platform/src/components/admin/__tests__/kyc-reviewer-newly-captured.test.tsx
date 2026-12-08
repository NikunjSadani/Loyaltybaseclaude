/**
 * S2 — re-KYC "nothing on file": the Gifsy reviewer sees which documents / fields were captured in slots that had
 * NOTHING on file (server getOne `reKycNotOnFile`), tagged "Newly captured — nothing was on file", so they are
 * verified from scratch (there is no previous copy to compare against).
 */
import React from 'react';
import { render, screen, cleanup, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { KYCReviewer } from '../kyc-reviewer';
import { NEWLY_CAPTURED_TAG } from '@/lib/rekyc-fields';

beforeEach(() => {
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const docs = [
  { id: 'd1', type: 'selfie', label: 'Owner Photo', url: 'data:image/jpeg;base64,/9j/4AAQ', status: 'pending' as const },
  { id: 'd2', type: 'store_board_photo', label: 'Store Board Photo', url: 'data:image/jpeg;base64,/9j/4AAQ', status: 'pending' as const },
];
const noop = () => {};

describe('KYCReviewer — newly captured (nothing was on file)', () => {
  it('tags ONLY the newly captured document and lists it (+ text fields) in a banner', () => {
    render(
      <KYCReviewer partnerId="p1" partnerName="Acme" documents={docs} onApprove={noop} onReject={noop} onRequestReupload={noop}
        newlyCapturedDocTypes={['SELFIE']} newlyCapturedFieldLabels={['Pincode']} />,
    );
    const banner = screen.getByTestId('newly-captured-banner');
    expect(banner).toHaveTextContent(NEWLY_CAPTURED_TAG);
    expect(banner).toHaveTextContent('Pincode, Owner Photo');
    const tags = screen.getAllByTestId('newly-captured-tag');
    expect(tags).toHaveLength(1);
    expect(within(tags[0].closest('button') as HTMLElement).getByText('Owner Photo')).toBeInTheDocument();
  });

  it('nothing newly captured → no banner, no tag (unchanged reviewer)', () => {
    render(<KYCReviewer partnerId="p1" partnerName="Acme" documents={docs} onApprove={noop} onReject={noop} onRequestReupload={noop} />);
    expect(screen.queryByTestId('newly-captured-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('newly-captured-tag')).not.toBeInTheDocument();
  });
});
