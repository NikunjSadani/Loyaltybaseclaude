/**
 * Daily Ops Digest — "Invoices without GST" (KYC-GOV-REGISTRATION §14-3, owner-approved 2026-11-28): collector over the
 * durable INVOICE_GST_FLAGS audit rows + the rendered section (present / absent, tenant label, no PAN / GSTIN).
 */
import { buildDailyOpsDigest, digestWindow, failedSections, needsAttention } from './daily-ops-digest-report';
import { INVOICE_GST_CHECK_LABELS, invoiceGstCheckOf, invoiceGstFlagsDigest, MAX_INVOICE_GST_FLAG_ROWS } from './invoice-gst-flags-digest';
import type { DigestInput, SectionResult, TenantDigest } from './report.types';

const ok = <T,>(data: T): SectionResult<T> => ({ ok: true, data });
const zeroBucket = { pending: 0, within: 0, nearing: 0, breached: 0 };
const WINDOW = { startMs: Date.UTC(2026, 10, 27, 4, 0), endMs: Date.UTC(2026, 10, 28, 4, 0), label: 'Fri 27 Nov, 09:30 → Sat 28 Nov, 09:30 IST' } as any;

/** The reason texts the invoicing paths write (invoice-gst-identity.ts), incl. their masked PAN / GSTIN. */
const R = {
  noGroup: 'Invoiced without GST — the outlet has no GSTIN of its own and its parent–child group has no valid GSTIN to invoice on — add the group\'s GSTIN',
  type: "Invoiced without GST — Group GSTIN's registration type not set yet — approve an outlet holding 19…F1Z5",
  pan: "TDS invoice issued without GST — the outlet has no GSTIN of its own and its PAN (…999Z) does not match the PAN inside its group's GSTIN (…234F) — correct the PAN",
  unreg: 'Linked to this month\'s existing invoice issued without GST — Outlet set to Unregistered but its group has GSTIN 19…F1Z5 — review its GST Registration Type',
};

function fakeDb(rows: Array<{ entityId: string; metadata: unknown }>) {
  return {
    auditLog: { findMany: jest.fn(async (_a?: any) => rows) },
    creditBatch: { findMany: jest.fn(async (_a?: any) => [{ id: 'b1', batchCode: 'CB-2026-11-004' }]) },
    creditPayoutDownload: { findMany: jest.fn(async (_a?: any) => [{ id: 'd1', downloadCode: 'PD-2026-11-002' }]) },
  };
}

describe('invoiceGstFlagsDigest (collector)', () => {
  it('maps every stored reason to a plain-words check', () => {
    expect(invoiceGstCheckOf(R.noGroup)).toBe('NO_GROUP_GSTIN');
    expect(invoiceGstCheckOf(R.type)).toBe('TYPE_NOT_SET');
    expect(invoiceGstCheckOf(R.pan)).toBe('PAN_MISMATCH');
    expect(invoiceGstCheckOf(R.unreg)).toBe('UNREGISTERED');
    expect(invoiceGstCheckOf('something else')).toBe('OTHER');
  });

  it('reads the window’s INVOICE_GST_FLAGS rows of THIS tenant; one row per flagged outlet with its reference', async () => {
    const d = fakeDb([
      { entityId: 'bajaj:2026-11', metadata: { clientId: 'bajaj', source: 'GENERATE', period: '2026-11', flags: [{ outletCode: 'O1', reason: R.type, invoiceNumber: 'TGSL-VIS-O1-202611-001' }] } },
      { entityId: 'b1', metadata: { clientId: 'bajaj', source: 'CONFIRM', period: '2026-11', flags: [{ outletCode: 'O2', reason: R.unreg }] } },
      { entityId: 'd1', metadata: { clientId: 'bajaj', source: 'PAID', period: '2026-11', flags: [{ outletCode: 'O3', reason: R.pan }, { outletCode: 'O4', reason: R.noGroup }] } },
      // A row of ANOTHER tenant that slipped through the JSON filter is dropped (defence in depth).
      { entityId: 'x', metadata: { clientId: 'deoleo', source: 'GENERATE', period: '2026-11', flags: [{ outletCode: 'D1', reason: R.type }] } },
    ]);
    const s = await invoiceGstFlagsDigest(d as never, 'bajaj', WINDOW);
    expect(s).toEqual({
      total: 4,
      rows: [
        { outletCode: 'O1', check: INVOICE_GST_CHECK_LABELS.TYPE_NOT_SET, reference: 'TGSL-VIS-O1-202611-001 · Invoice run 2026-11' },
        { outletCode: 'O2', check: INVOICE_GST_CHECK_LABELS.UNREGISTERED, reference: 'Upload CB-2026-11-004 (2026-11)' },
        { outletCode: 'O3', check: INVOICE_GST_CHECK_LABELS.PAN_MISMATCH, reference: 'TDS invoice — payout file PD-2026-11-002 paid (2026-11)' },
        { outletCode: 'O4', check: INVOICE_GST_CHECK_LABELS.NO_GROUP_GSTIN, reference: 'TDS invoice — payout file PD-2026-11-002 paid (2026-11)' },
      ],
    });
    const q = d.auditLog.findMany.mock.calls[0][0];
    expect(q.where).toEqual({
      entityType: 'INVOICE_GST_FLAGS',
      createdAt: { gte: new Date(WINDOW.startMs), lt: new Date(WINDOW.endMs) },
      metadata: { path: ['clientId'], equals: 'bajaj' },
    });
    // Reference lookups are tenant-scoped.
    expect(d.creditBatch.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['b1'] }, clientId: 'bajaj' });
    expect(d.creditPayoutDownload.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['d1'] }, clientId: 'bajaj' });
  });

  it('round 2 item 3: ONE row per (tenant, outlet, period, invoice kind) — regenerations / linked confirms do not double count; the newest reference wins', async () => {
    const d = fakeDb([
      // newest first (the query orders createdAt desc)
      { entityId: 'b1', metadata: { clientId: 'bajaj', source: 'CONFIRM', period: '2026-11', flags: [{ outletCode: 'O1', reason: R.unreg, period: '2026-11', invoiceKind: 'SERVICE' }] } },
      { entityId: 'bajaj:2026-11', metadata: { clientId: 'bajaj', source: 'GENERATE', period: '2026-11', flags: [{ outletCode: 'O1', reason: R.type, invoiceNumber: 'TGSL-VIS-O1-202611-001' }] } },
      { entityId: 'bajaj:2026-11', metadata: { clientId: 'bajaj', source: 'GENERATE', period: '2026-11', flags: [{ outletCode: 'O1', reason: R.type }] } },
      // Same outlet + month but the TDS invoice — a different invoice, counted separately.
      { entityId: 'd1', metadata: { clientId: 'bajaj', source: 'PAID', period: '2026-11', flags: [{ outletCode: 'O1', reason: R.pan }] } },
      // Same outlet, another month — separate.
      { entityId: 'bajaj:2026-10', metadata: { clientId: 'bajaj', source: 'GENERATE', period: '2026-10', flags: [{ outletCode: 'O1', reason: R.type }] } },
    ]);
    const s = await invoiceGstFlagsDigest(d as never, 'bajaj', WINDOW);
    expect(s?.total).toBe(3);
    expect(s?.rows.map((r) => [r.outletCode, r.reference])).toEqual([
      ['O1', 'Upload CB-2026-11-004 (2026-11)'],
      ['O1', 'TDS invoice — payout file PD-2026-11-002 paid (2026-11)'],
      ['O1', 'Invoice run 2026-10'],
    ]);
  });
  it('owner 2026-11-28: a parent-type reason is grouped under "type not known yet"; distinct parents → "Parent registration type needed: N groups"', async () => {
    const parentReason = (code: string) => `Invoiced without GST — Parent ${code}'s GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent`;
    const d = fakeDb([
      { entityId: 'bajaj:2026-11', metadata: { clientId: 'bajaj', source: 'GENERATE', period: '2026-11', flags: [
        { outletCode: 'O1', reason: parentReason('PAR-001') },
        { outletCode: 'O2', reason: parentReason('PAR-001') },
        { outletCode: 'O3', reason: parentReason('PAR-002') },
        { outletCode: 'O4', reason: R.type },
      ] } },
    ]);
    const s = await invoiceGstFlagsDigest(d as never, 'bajaj', WINDOW);
    expect(s?.total).toBe(4);
    expect(s?.parentTypeNeeded).toBe(2);
    expect(s?.rows.every((r) => r.check === INVOICE_GST_CHECK_LABELS.TYPE_NOT_SET)).toBe(true);
    const t = tenant('bajaj', 'Bajaj', { invoiceGstFlags: ok(s!) });
    expect(needsAttention(t)).toEqual([
      '4 invoices issued WITHOUT GST — group GSTIN could not be used (see "Invoices without GST")',
      'Parent registration type needed: 2 groups',
    ]);
    // The partner codes are not printed in the email (plain check label only).
    expect(buildDailyOpsDigest(input([t])).html).not.toContain('PAR-001');
    // No parent case → no such bullet / key.
    const s2 = await invoiceGstFlagsDigest(fakeDb([{ entityId: 'x', metadata: { clientId: 'bajaj', source: 'GENERATE', period: '2026-11', flags: [{ outletCode: 'O4', reason: R.type }] } }]) as never, 'bajaj', WINDOW);
    expect(s2 && 'parentTypeNeeded' in s2).toBe(false);
  });
  it('nothing in the window → null (no section); rows capped, total kept', async () => {
    expect(await invoiceGstFlagsDigest(fakeDb([]) as never, 'bajaj', WINDOW)).toBeNull();
    const many = Array.from({ length: MAX_INVOICE_GST_FLAG_ROWS + 5 }, (_, i) => ({ outletCode: `O${i}`, reason: R.type }));
    const s = await invoiceGstFlagsDigest(fakeDb([{ entityId: 'bajaj:2026-11', metadata: { clientId: 'bajaj', source: 'GENERATE', period: '2026-11', flags: many } }]) as never, 'bajaj', WINDOW);
    expect(s?.total).toBe(MAX_INVOICE_GST_FLAG_ROWS + 5);
    expect(s?.rows).toHaveLength(MAX_INVOICE_GST_FLAG_ROWS);
  });
});

function tenant(clientId: string, name: string, extra: Partial<TenantDigest> = {}): TenantDigest {
  return {
    clientId,
    name,
    kyc: ok({ submitted: 0, approved: 0, rejected: 0, field: { ...zeroBucket }, gifsy: { ...zeroBucket }, gifsyFastTracked: 0, fieldFastTrackedExcluded: 0 }),
    points: ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 0 }),
    redemptions: ok({ requested: 0, completed: 0, failed: 0, failedNotRefunded: 0, failedRows: [] }),
    payouts: ok({
      batchesConfirmed: 0, batchPoints: 0, batchOutlets: 0, batchPayoutPaise: 0n, creditPaid: 0, creditPaidPaise: 0n,
      creditSettledByTds: 0, creditSettledByTdsPaise: 0n, redemptionPaid: 0, redemptionPaidPaise: 0n, failedOrReturned: 0,
      awaitingUtr: 0, awaitingUtrPaise: 0n, openFailedCredit: 0, openFailedCreditPaise: 0n, openFailedRedemption: 0,
    }),
    messages: ok({ otpFailed: 0, smsFailed: 0, whatsappFailed: 0, broadcastFailed: 0 }),
    ...extra,
  } as TenantDigest;
}
const input = (tenants: TenantDigest[]): DigestInput => ({ window: digestWindow(Date.UTC(2026, 10, 28, 4, 0)), dateLabel: '28 Nov 2026', tenants });

describe('Daily Ops Digest — "Invoices without GST" section', () => {
  const section = ok({
    total: 2,
    rows: [
      { outletCode: 'BJ-0042', check: INVOICE_GST_CHECK_LABELS.TYPE_NOT_SET, reference: 'TGSL-VIS-BJ-0042-202611-003 · Invoice run 2026-11' },
      { outletCode: 'BJ-0077', check: INVOICE_GST_CHECK_LABELS.PAN_MISMATCH, reference: 'TDS invoice — payout file PD-2026-11-002 paid (2026-11)' },
    ],
  });

  it('present for the tenant with flags, under that tenant’s label; a "needs attention" bullet; no PAN / GSTIN in the email', () => {
    let r: ReturnType<typeof buildDailyOpsDigest>;
    try {
      r = buildDailyOpsDigest(input([tenant('bajaj', 'Bajaj Consumer Care', { invoiceGstFlags: section }), tenant('deoleo', 'Deoleo')]));
    } catch (e) {
      // The quiet fixtures above are minimal; the section must still render on its own.
      throw e;
    }
    const html = r.html;
    expect(html).toContain('data-section="Invoices without GST"');
    const block = html.slice(html.indexOf('data-tenant="bajaj"'), html.indexOf('data-tenant="deoleo"'));
    expect(block).toContain('Bajaj Consumer Care');
    expect(block).toContain('Invoices without GST');
    expect(block).toContain('BJ-0042');
    expect(block).toContain('TGSL-VIS-BJ-0042-202611-003');
    expect(block).toContain('PAN does not match');
    expect(block).toContain('registration type not known yet');
    expect(block).toMatch(/2 invoices were issued without GST/);
    // Deoleo (no flags) has no such section.
    expect(html.slice(html.indexOf('data-tenant="deoleo"'))).not.toContain('Invoices without GST');
    // No PAN / GSTIN (masked or not) is printed.
    expect(html).not.toMatch(/[A-Z]{5}\d{4}[A-Z]/);
    expect(html).not.toMatch(/\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]/);
    expect(html).not.toMatch(/…\d{3}[A-Z]|19…/);
    expect(needsAttention(tenant('bajaj', 'Bajaj', { invoiceGstFlags: section }))).toContain(
      '2 invoices issued WITHOUT GST — group GSTIN could not be used (see "Invoices without GST")',
    );
  });

  it('absent on a day with none (key not set by the collector)', () => {
    const r = buildDailyOpsDigest(input([tenant('bajaj', 'Bajaj')]));
    expect(r.html).not.toContain('Invoices without GST');
    expect(needsAttention(tenant('bajaj', 'Bajaj'))).toEqual([]);
  });

  it('a section that failed to load is reported (degraded run), never hidden', () => {
    const t = tenant('bajaj', 'Bajaj', { invoiceGstFlags: { ok: false, error: 'db timeout' } });
    expect(failedSections(input([t]))).toEqual([{ key: 'bajaj/invoiceGstFlags', label: 'Bajaj: Invoices without GST' }]);
    expect(needsAttention(t)).toEqual(["Couldn't load the Invoices without GST section"]);
  });
});
