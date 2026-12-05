// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * POS — D3 place of supply: the helper line, and the visibility-invoice PDF prints it only when the snapshot has it.
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';

const texts: string[] = [];
vi.mock('jspdf', () => {
  class FakePdf {
    text(t: string | string[]) { texts.push(Array.isArray(t) ? t.join(' ') : t); return this; }
    splitTextToSize(t: string) { return [t]; }
    getTextWidth(t: string) { return t.length; }
    save() {}
    // Every other jsPDF call is a no-op that returns `this`.
    [k: string]: unknown;
  }
  const proxied = function () {
    return new Proxy(new FakePdf(), {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string | symbol, unknown>)[prop];
        return () => target;
      },
    });
  };
  return { jsPDF: proxied };
});

import { placeOfSupplyLine } from '../place-of-supply';
import { generateVisibilityInvoicePDF } from '../VisibilityInvoicePDF';
import type { VisibilityInvoice } from '@/lib/invoice';

const INV = {
  id: 'i1', invoiceNumber: 'TGSL-VIS-1', invoiceNumberEdited: false, status: 'GENERATED', period: '2026-10',
  periodLabel: 'October 2026', outletId: '', outletCode: 'BJ1', outletName: 'Shop', firmName: 'Shop Firm',
  partnerName: 'Owner', mobile: '', retailerState: 'Maharashtra', panNumber: 'ABCPS1234D', gstNumber: '19ABCPS1234D1Z5',
  entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR', bankName: '', accountNumber: '', ifscCode: '',
  baseAmount: 1000, gstApplicable: true, gstType: 'CGST_SGST', cgst: 90, sgst: 90, igst: 0, totalGST: 180,
  totalInvoiceAmount: 1180, tdsRate: 0, tdsAmount: 0, netDisbursed: 1000, generatedAt: '2026-10-31T00:00:00.000Z',
  paidAt: null, uploadBatchId: '', sacCode: '998361', description: 'Visibility services',
} as unknown as VisibilityInvoice;

describe('POS — place of supply', () => {
  beforeEach(() => { texts.length = 0; });

  it('POS1: helper line — present / name only / absent', () => {
    expect(placeOfSupplyLine({ placeOfSupply: 'West Bengal', placeOfSupplyStateCode: '19' })).toBe('Place of supply: West Bengal (19)');
    expect(placeOfSupplyLine({ placeOfSupply: 'West Bengal' })).toBe('Place of supply: West Bengal');
    expect(placeOfSupplyLine({})).toBeNull();
    expect(placeOfSupplyLine({ placeOfSupply: '  ', placeOfSupplyStateCode: '19' })).toBeNull();
    expect(placeOfSupplyLine(undefined)).toBeNull();
  });

  it('POS2: the PDF prints the line for a GROUP-GSTIN invoice; the outlet state stays the address', async () => {
    await generateVisibilityInvoicePDF({ ...INV, placeOfSupply: 'West Bengal', placeOfSupplyStateCode: '19' });
    expect(texts).toContain('Place of supply: West Bengal (19)');
    expect(texts).toContain('Maharashtra, India');
  });

  it('POS3: absent → no place-of-supply line', async () => {
    await generateVisibilityInvoicePDF(INV);
    expect(texts.some((t) => t.startsWith('Place of supply'))).toBe(false);
    expect(texts).toContain('Maharashtra, India');
  });
});
