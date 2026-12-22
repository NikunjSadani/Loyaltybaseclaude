// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * "Follow the LIVE hierarchy" (owner 2026-12-22): the waiting-for-approval sentence names the LIVE approver, and says
 * LOUDLY when nobody live is left above the rep (server `noActiveApprover` + the message in `awaitingRole`).
 */
import { describe, it, expect } from 'vitest';
import { asPendingKyc, pendingKycSentence } from '@/components/kyc/pending-kyc-panel';

const base = {
  kycId: 'k1', status: 'PENDING_ASM_APPROVAL', submittedAt: '2026-12-01T00:00:00.000Z', submittedByName: 'Ishaan',
  awaitingName: 'Anita', awaitingRole: 'Area Sales Manager', filedViaOutlet: null,
};

describe('pending KYC sentence — live approver / no approver', () => {
  it('names the live approver', () => {
    expect(pendingKycSentence(asPendingKyc(base)!)).toContain('waiting for approval by Anita (Area Sales Manager)');
  });

  it('nobody live above the rep → says so (never "waiting for the No active manager…")', () => {
    const p = asPendingKyc({
      ...base, status: 'PENDING_SO_APPROVAL', awaitingName: null, noActiveApprover: true,
      awaitingRole: 'No active manager above this rep — Gifsy/admin action needed',
    })!;
    expect(p.noActiveApprover).toBe(true);
    const s = pendingKycSentence(p);
    expect(s).toContain('is already submitted');
    expect(s).toContain('but no active manager above this rep — Gifsy/admin action needed.');
    expect(s).not.toContain('waiting for approval by');
  });
});
