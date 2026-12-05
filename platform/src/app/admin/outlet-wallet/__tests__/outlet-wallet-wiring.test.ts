// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Outlet Wallet page — frozen backend contract wiring.
 *
 * Mirrors the source-assertion style of admin/__tests__/admin-pages-wiring.test.ts:
 * cheap, render-free guards that the GIFSY-only points-wallet page stays wired to the
 * three frozen endpoints, encodes the outletCode in the path, reuses the partner
 * presentational components, and stays guarded to GIFSY_ADMIN + GIFSY_STAFF (assumed staff).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const ROOT = resolve(__dirname, '../../../..'); // → platform/src

function src(rel: string): string {
  return readFileSync(resolve(ROOT, rel), 'utf-8');
}

const PAGE   = 'app/admin/outlet-wallet/page.tsx';
const LAYOUT = 'app/admin/outlet-wallet/layout.tsx';

describe('Outlet Wallet — page wiring', () => {
  it('loads the outlet id list from GET /api/admin/outlets/ids', () => {
    expect(src(PAGE)).toMatch(/\/api\/admin\/outlets\/ids/);
  });

  it('fetches the wallet summary with an encoded outletCode', () => {
    const code = src(PAGE);
    expect(code).toMatch(/\/api\/wallet\/admin\/outlet\/\$\{encodeURIComponent\([^)]+\)\}\/summary/);
  });

  it('2026-12-05 audit: the on-screen list is the FULL statement loaded once with no range (like partner/sales) — no …/transactions reads', () => {
    const code = src(PAGE);
    expect(code).toMatch(/\/api\/wallet\/admin\/outlet\/\$\{encodeURIComponent\(code\)\}\/statement`/);
    expect(code).toMatch(/fetch\(statementBase\(selectedCode\)\)/);
    expect(code).not.toMatch(/\/transactions/);
  });

  it('posts a manual adjust to POST /api/wallet/adjust with the frozen body fields', () => {
    const code = src(PAGE);
    expect(code).toMatch(/\/api\/wallet\/adjust/);
    expect(code).toMatch(/method:\s*'POST'/);
    // Frozen body: partnerId (from summary, never asked), amount, type, reason, approvedBy
    expect(code).toMatch(/partnerId:\s*summary\.partnerId/);
    expect(code).toMatch(/amount:/);
    expect(code).toMatch(/type:\s*adjType/);
    expect(code).toMatch(/reason:/);
    expect(code).toMatch(/approvedBy:/);
  });

  it('reuses the partner passbook row (TransactionItem)', () => {
    const code = src(PAGE);
    expect(code).toMatch(/@\/components\/wallet\/transaction-item/);
  });

  it('does NOT reuse BalanceCard (its headline mislabels the current earned bucket as "Lifetime Earned")', () => {
    // The admin view leads with a correctly-labelled "Available to redeem" headline instead.
    const code = src(PAGE);
    expect(code).not.toMatch(/@\/components\/wallet\/balance-card/);
    expect(code).toMatch(/Available to redeem/);
  });

  it('owner decision 2 (2026-11-19): a negative balance is shown as it is with the shared note — no ₹ value — and passbook rows carry the reversal reference', () => {
    const code = src(PAGE);
    expect(code).toMatch(/@\/lib\/wallet-negative/);
    expect(code).toMatch(/wallet\.redeemablePoints < 0 \? \(/);
    expect(code).toMatch(/admin-negative-balance-note/);
    expect(code).toMatch(/<TransactionItem key=\{tx\.id\} transaction=\{tx\} showReversalRef \/>/);
    // Rows are mapped by the SHARED partner/sales mapper (which carries reversalRef for CREDIT_REVERSAL).
    expect(code).toMatch(/mapStatementRows/);
    expect(src('components/wallet/outlet-wallet-view.tsx')).toMatch(/reversalRef:\s+t\.referenceType === 'CREDIT_REVERSAL'/);
  });

  it('2026-12-05: the passbook + download come from the admin statement route (encoded code, from/to) via the shared pieces', () => {
    const code = src(PAGE);
    // Download: the picked range at click time.
    expect(code).toMatch(/`\$\{statementBase\(code\)\}\?\$\{params\.toString\(\)\}`/);
    expect(code).toMatch(/fetch\(statementUrl\(code, from, to\)\)/);
    expect(code).toMatch(/new URLSearchParams\(\{ from, to \}\)/);
    expect(code).toMatch(/@\/components\/wallet\/statement-download-button/);
    expect(code).toMatch(/@\/components\/wallet\/statement-period-picker/);
    expect(code).toMatch(/buildStatementDoc\(/);
    expect(code).toMatch(/fileBase=\{`wallet-statement-\$\{selectedCode\}-\$\{activeFrom\}_\$\{activeTo\}`\}/);
  });

  it('2026-12-05: ₹ payouts come from the admin payouts route and feed the shared doc builder (never [] / points-only)', () => {
    const code = src(PAGE);
    expect(code).toMatch(/\/api\/wallet\/admin\/outlet\/\$\{encodeURIComponent\(selectedCode\)\}\/payouts/);
    expect(code).toMatch(/buildStatementDoc\(api, outletPayoutEntries,/);
    expect(code).not.toMatch(/buildStatementDoc\(api, \[\]/);
    expect(code).toMatch(/if \(!outletPayoutEntries\) throw/);
    expect(code).toMatch(/@\/components\/wallet\/payout-statement-row/);
  });

  it('uses the SearchableSelect outlet picker', () => {
    expect(src(PAGE)).toMatch(/@\/components\/ui\/searchable-select/);
  });

  it('disables the adjust button when the outlet has no wallet', () => {
    const code = src(PAGE);
    // hasWallet gates the Adjust button's disabled state
    expect(code).toMatch(/disabled=\{!hasWallet\}/);
    expect(code).toMatch(/no wallet yet/i);
  });

  it('confirms before submitting (a confirm step, not a pending queue)', () => {
    const code = src(PAGE);
    expect(code).toMatch(/adjConfirming/);
    expect(code).toMatch(/Confirm & submit/);
  });

  it('renders the adjust modal as an accessible dialog', () => {
    const code = src(PAGE);
    expect(code).toMatch(/role="dialog"/);
    expect(code).toMatch(/aria-modal="true"/);
  });

  it('treats points as whole integers — no ×100 / ÷100 on points values', () => {
    const code = src(PAGE);
    expect(code).not.toMatch(/redeemablePoints\s*\/\s*100/);
    expect(code).not.toMatch(/points\s*\*\s*100/);
  });
});

describe('Outlet Wallet — route guard', () => {
  it('guards the page to GIFSY_ADMIN + GIFSY_STAFF via RequireAuth', () => {
    // RBAC Option-X: an assumed GIFSY_STAFF (with wallet permissions) must be admitted, or the
    // gifsyOnly nav link loops (rejected → getRoleHome → /gifsy → back into /admin). The backend
    // still enforces wallet:read / wallet:adjust per endpoint.
    const code = src(LAYOUT);
    expect(code).toMatch(/RequireAuth/);
    expect(code).toMatch(/allowedRoles=\{\['GIFSY_ADMIN', 'GIFSY_STAFF'\]\}/);
  });
});
