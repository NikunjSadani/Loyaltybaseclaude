/// <reference types="vitest/globals" />
/**
 * IGF — <InvoiceGstFlags> (KYC-GOV-REGISTRATION-DESIGN.md §14-3, "no silent pass-through").
 *  IGF1: absent / empty / malformed → renders nothing
 *  IGF2: "invoiced without GST" list, role=alert + aria-live, prefix stripped, masked PAN shown as provided
 *  IGF3: rows grouped by the failed check (group GSTIN / Unregistered / type not set / linked), each with its own heading + next step
 *  IGF4: TDS wording
 *  IGF5: ≤ 10 rows → no Copy/Download; > 10 → Copy (clipboard text) + Download (CSV)
 */

import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const downloadBlob = vi.fn();
vi.mock('@/lib/download', () => ({ downloadBlob: (...a: unknown[]) => downloadBlob(...a) }));

import { InvoiceGstFlags, readInvoiceGstFlags, invoiceGstFlagKind, invoiceGstNextStep } from '../invoice-gst-flags';

const PAN_REASON =
  "the outlet has no GSTIN of its own and its PAN (…234F) does not match the PAN inside its group's GSTIN (…999Z) — correct the PAN, or give the outlet its own GSTIN";

describe('IGF — InvoiceGstFlags', () => {
  beforeEach(() => downloadBlob.mockReset());

  it('IGF1: renders nothing when the key is absent, empty or not a list', () => {
    const { container, rerender } = render(<InvoiceGstFlags flags={undefined} />);
    expect(container.innerHTML).toBe('');
    rerender(<InvoiceGstFlags flags={[]} />);
    expect(container.innerHTML).toBe('');
    rerender(<InvoiceGstFlags flags={'x' as unknown as []} />);
    expect(container.innerHTML).toBe('');
    expect(readInvoiceGstFlags([null, 3, { outletCode: 'A', reason: 'r' }])).toEqual([{ outletCode: 'A', reason: 'r' }]);
  });

  it('IGF2: lists outlets invoiced without GST as an alert', async () => {
    render(<InvoiceGstFlags flags={[
      { outletCode: 'BJ101', reason: `Invoiced without GST — ${PAN_REASON}` },
      { outletCode: 'BJ102', reason: 'Invoiced without GST — the outlet has no GSTIN of its own and its parent–child group has no valid GSTIN to invoice on' },
    ]} />);
    const box = await screen.findByRole('alert');
    expect(box).toHaveAttribute('aria-live', 'assertive');
    const list = within(box).getByTestId('invoice-gst-flags-group-gstin');
    expect(list).toHaveTextContent("2 outlets were invoiced without GST — the group GSTIN couldn't be used:");
    expect(list).toHaveTextContent('BJ101');
    expect(list).toHaveTextContent('The outlet has no GSTIN of its own and its PAN (…234F) does not match');
    expect(list).not.toHaveTextContent('Invoiced without GST —');
    // Mixed causes in one group → each distinct next step is listed.
    const steps = screen.getByTestId('invoice-gst-flags-group-gstin-next-step');
    expect(within(steps).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      "Correct the outlet's PAN (it must match the PAN inside the group GSTIN).",
      'Add a GSTIN to the group (parent or a member) or set this outlet to Unregistered.',
    ]);
    for (const id of ['unregistered', 'type-not-set', 'linked']) expect(screen.queryByTestId(`invoice-gst-flags-${id}`)).toBeNull();
    expect(screen.getByTestId('invoice-gst-flags-next-step')).toHaveTextContent('run Generate invoices for this month again');
  });

  it('IGF3: rows are grouped by the failed check, each with an accurate heading + next step', async () => {
    render(<InvoiceGstFlags flags={[
      { outletCode: 'BJ1', reason: `Invoiced without GST — ${PAN_REASON}` },
      { outletCode: 'BJ2', reason: 'Invoiced without GST — Outlet set to Unregistered but its group has GSTIN 19ABCPS…1Z5 — review its GST Registration Type' },
      { outletCode: 'BJ3', reason: "Invoiced without GST — Group GSTIN's registration type not set yet — approve an outlet holding 19ABCPS…1Z5" },
      { outletCode: 'BJ4', reason: "Invoiced without GST — Parent BJ0's GST Registration Type isn't set" },
      { outletCode: 'BJ5', reason: `Linked to this month's existing invoice issued without GST — ${PAN_REASON}` },
    ]} />);
    const group = await screen.findByTestId('invoice-gst-flags-group-gstin');
    expect(group).toHaveTextContent("1 outlet was invoiced without GST — the group GSTIN couldn't be used:");
    expect(group).toHaveTextContent('BJ1');
    expect(group).not.toHaveTextContent('BJ2');

    const unreg = screen.getByTestId('invoice-gst-flags-unregistered');
    expect(unreg).toHaveTextContent('1 outlet was invoiced without GST — the outlet is set to Unregistered although its group has a GSTIN:');
    expect(unreg).toHaveTextContent('BJ2');
    expect(unreg).toHaveTextContent('Outlet set to Unregistered but its group has GSTIN 19ABCPS…1Z5');
    expect(screen.getByTestId('invoice-gst-flags-unregistered-next-step')).toHaveTextContent("Review the outlet's GST Registration Type.");

    const type = screen.getByTestId('invoice-gst-flags-type-not-set');
    expect(type).toHaveTextContent("2 outlets were invoiced without GST — the group's Regular/Composition type isn't set:");
    expect(type).toHaveTextContent('BJ3');
    expect(type).toHaveTextContent('BJ4');
    const typeSteps = screen.getByTestId('invoice-gst-flags-type-not-set-next-step');
    expect(within(typeSteps).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      "Approve an outlet holding that GSTIN (it sets the group's type).",
      'Set Regular/Composition on the parent (Owner Groups).',
    ]);
    // A single-cause group shows one plain line (no list).
    expect(within(screen.getByTestId('invoice-gst-flags-group-gstin-next-step')).queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.getByTestId('invoice-gst-flags-group-gstin-next-step'))
      .toHaveTextContent("Correct the outlet's PAN (it must match the PAN inside the group GSTIN).");
    // The linked row's step follows its own underlying reason.
    expect(screen.getByTestId('invoice-gst-flags-linked-next-step'))
      .toHaveTextContent("Correct the outlet's PAN (it must match the PAN inside the group GSTIN).");

    const linked = screen.getByTestId('invoice-gst-flags-linked');
    expect(linked).toHaveTextContent("1 outlet was linked to this month's existing invoice, which was issued without GST:");
    expect(linked).toHaveTextContent('BJ5');
    expect(linked).not.toHaveTextContent('Linked to this month');
    expect(linked).toHaveTextContent('The outlet has no GSTIN of its own and its PAN (…234F)');
  });

  it('IGF3b: kind classifier (curly or straight apostrophe; unknown → group GSTIN)', () => {
    expect(invoiceGstFlagKind("Invoiced without GST — Parent BJ0’s GST Registration Type isn’t set")).toBe('TYPE_NOT_SET');
    expect(invoiceGstFlagKind('TDS invoice issued without GST — something new')).toBe('GROUP_GSTIN');
    expect(invoiceGstFlagKind('Not invoiced (REGULAR without a usable GSTIN) — x')).toBe('GROUP_GSTIN');
  });

  it('IGF3c: next step per reason; unknown reason → the group fallback', () => {
    expect(invoiceGstNextStep('TDS invoice issued without GST — something new', 'FALLBACK')).toBe('FALLBACK');
    expect(invoiceGstNextStep("Parent BJ0’s GST Registration Type isn’t set", 'F')).toBe('Set Regular/Composition on the parent (Owner Groups).');
    expect(invoiceGstNextStep("the PAN being invoiced (…1234) does not match the PAN inside the GSTIN this month's invoices use (…9999Z)", 'F'))
      .toBe("Correct the outlet's PAN (it must match the PAN inside the group GSTIN).");
  });

  it('IGF4: TDS wording', async () => {
    render(<InvoiceGstFlags context="tds" flags={[{ outletCode: 'BJ9', reason: `TDS invoice issued without GST — ${PAN_REASON}` }]} />);
    expect(await screen.findByTestId('invoice-gst-flags-group-gstin'))
      .toHaveTextContent("1 outlet got its TDS invoice without GST — the group GSTIN couldn't be used:");
    expect(screen.getByTestId('invoice-gst-flags-next-step')).toHaveTextContent('not changed automatically');
  });

  it('IGF4b: payout-download (raised when paid) wording, singular', async () => {
    render(<InvoiceGstFlags context="tds-download" flags={[
      { outletCode: 'BJ9', reason: `TDS invoice (raised when paid) will be issued without GST — ${PAN_REASON}` },
      { outletCode: 'BJ8', reason: 'TDS invoice (raised when paid) will be issued without GST — Outlet set to Unregistered but its group has GSTIN 19A…1Z5 — review its GST Registration Type' },
    ]} />);
    const list = await screen.findByTestId('invoice-gst-flags-group-gstin');
    expect(list).toHaveTextContent("1 outlet's TDS invoice (raised when paid) will be issued without GST — the group GSTIN couldn't be used:");
    expect(list).not.toHaveTextContent(/BJ\d+\s*—\s*TDS invoice/);
    expect(screen.getByTestId('invoice-gst-flags-unregistered'))
      .toHaveTextContent("1 outlet's TDS invoice (raised when paid) will be issued without GST — the outlet is set to Unregistered although its group has a GSTIN:");
    expect(screen.getByTestId('invoice-gst-flags-next-step')).toHaveTextContent('before the UTR results are applied');
  });

  it('IGF5: Copy / Download only above 10 rows', async () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => ({ outletCode: `=X${i}`, reason: `Invoiced without GST — reason ${i}` }));
    const { rerender } = render(<InvoiceGstFlags flags={make(10)} />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: /copy list/i })).toBeNull();

    rerender(<InvoiceGstFlags flags={make(11)} />);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fireEvent.click(await screen.findByRole('button', { name: /copy list/i }));
    expect(await screen.findByText('List copied.')).toBeInTheDocument();
    expect(writeText.mock.calls[0][0]).toContain('=X10\tReason 10');

    fireEvent.click(screen.getByRole('button', { name: /download list/i }));
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    const [blob, name] = downloadBlob.mock.calls[0] as [Blob, string];
    expect(name).toBe('group-gstin-not-used.csv');
    // jsdom's Blob has no .text() — read it with FileReader.
    const text = await new Promise<string>((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.readAsText(blob);
    });
    expect(text).toContain('Outlet code,Reason');
    expect(text).toContain(`"'=X0","Reason 0"`); // formula-guarded
  });
});
