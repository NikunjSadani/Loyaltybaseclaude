/// <reference types="vitest/globals" />
/**
 * Gifsy console → client → "Programme Terms & Conditions" (owner request 2026-12-14).
 *   PTS-1 none uploaded → loud "No programme terms uploaded" note.
 *   PTS-2 current + history with View links (console route).
 *   PTS-3 client validation: missing label / non-PDF / > 10 MB → clear error, NO request.
 *   PTS-4 upload → confirm step ("goes live immediately for all users of <client>", recorded in consents) →
 *         multipart POST (file + versionLabel) → new current shown + success note. Cancel → no POST.
 *   PTS-5 duplicate label (case-insensitive, v1 vs V1) refused before confirm; an API refusal shows the API's message.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import { ProgramTermsSection, programTermsUploadProblem, PROGRAM_TERMS_MAX_BYTES } from '../program-terms-section';

const V = (id: string, label: string) => ({
  id, versionLabel: label, originalName: `terms-${label}.pdf`, sizeBytes: 2048,
  uploadedAt: '2026-12-14T10:00:00.000Z', uploadedByName: 'Gifsy Op',
  viewUrl: `/api/gifsy/clients/deoleo/program-terms/${id}/file`,
});
function json(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return Promise.resolve({ ok: status >= 200 && status < 300, status, statusText: '', json: () => Promise.resolve(body), text: () => Promise.resolve(text) });
}
const pdf = (name = 'terms.pdf', size = 10) => {
  const f = new File(['%PDF-1.7'], name, { type: name.endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

afterEach(() => { vi.unstubAllGlobals(); });

describe('programTermsUploadProblem', () => {
  it('validates label, presence, type and size', () => {
    expect(programTermsUploadProblem(pdf(), '')).toMatch(/version label/);
    expect(programTermsUploadProblem(pdf(), 'v<2>')).toMatch(/letters, numbers/);
    expect(programTermsUploadProblem(null, 'V2')).toMatch(/Choose the PDF/);
    expect(programTermsUploadProblem(pdf('terms.docx'), 'V2')).toMatch(/Only PDF/);
    // Generic + true for ANY non-PDF — an image is refused with the same message, which never mentions Word.
    const png = new File(['x'], 'terms.png', { type: 'image/png' });
    Object.defineProperty(png, 'size', { value: 10 });
    expect(programTermsUploadProblem(png, 'V2')).toBe('Only PDF files are accepted — please upload the terms as a PDF.');
    expect(programTermsUploadProblem(pdf('t.pdf', PROGRAM_TERMS_MAX_BYTES + 1), 'V2')).toMatch(/too large/);
    expect(programTermsUploadProblem(pdf('t.pdf', 0), 'V2')).toMatch(/empty/);
    expect(programTermsUploadProblem(pdf(), 'V2')).toBeNull();
  });
});

describe('ProgramTermsSection', () => {
  it('PTS-1: none uploaded → loud note', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ success: true, data: { current: null, history: [] } })));
    render(<ProgramTermsSection slug="bajaj" />);
    expect(await screen.findByTestId('program-terms-none')).toHaveTextContent(/No programme terms uploaded/);
  });

  it('PTS-2: current + earlier versions with console View links', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: { current: V('b', 'V2'), history: [V('b', 'V2'), V('a', 'V1')] } }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ProgramTermsSection slug="deoleo" />);
    const cur = await screen.findByTestId('program-terms-current');
    expect(cur).toHaveTextContent('Current: V2');
    expect(cur.querySelector('a')?.getAttribute('href')).toBe('/api/gifsy/clients/deoleo/program-terms/b/file');
    expect(cur.querySelector('a')?.getAttribute('target')).toBe('_blank');
    expect(screen.getByTestId('program-terms-history')).toHaveTextContent('V1');
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe('/api/gifsy/clients/deoleo/program-terms');
  });

  it('PTS-3: a Word file is refused client-side with a clear error and no POST', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: { current: null, history: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ProgramTermsSection slug="deoleo" />);
    await screen.findByTestId('program-terms-none');
    fireEvent.change(screen.getByPlaceholderText('e.g. V2'), { target: { value: 'V1' } });
    fireEvent.change(screen.getByLabelText('Terms PDF'), { target: { files: [pdf('terms.docx')] } });
    fireEvent.click(screen.getByRole('button', { name: /^upload$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Only PDF/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the initial GET only
  });

  it('PTS-4: upload → confirm (live immediately for all users of the client) → multipart POST → new current', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? json({ success: true, data: { current: V('n', 'V1'), history: [V('n', 'V1')] } }, 201)
        : json({ success: true, data: { current: null, history: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ProgramTermsSection slug="deoleo" clientName="Deoleo" />);
    await screen.findByTestId('program-terms-none');
    fireEvent.change(screen.getByPlaceholderText('e.g. V2'), { target: { value: ' V1 ' } });
    fireEvent.change(screen.getByLabelText('Terms PDF'), { target: { files: [pdf()] } });
    fireEvent.click(screen.getByRole('button', { name: /^upload$/i }));
    // confirm step first — nothing sent yet
    const confirm = await screen.findByTestId('program-terms-confirm');
    expect(confirm).toHaveTextContent(/goes live immediately for all users of Deoleo/);
    expect(confirm).toHaveTextContent(/every new KYC consent will record this version/);
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('program-terms-confirm')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^upload$/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, publish V1' }));
    expect(await screen.findByTestId('program-terms-current')).toHaveTextContent('Current: V1');
    expect(screen.getByRole('status')).toHaveTextContent('Version V1 is now live');
    const post = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST')!;
    expect(post[0]).toBe('/api/gifsy/clients/deoleo/program-terms');
    const fd = post[1]!.body as FormData;
    expect(fd.get('versionLabel')).toBe('V1');
    expect((fd.get('file') as File).name).toBe('terms.pdf');
  });

  it('PTS-5a: an existing label in another case (v1 vs V1) is refused before the confirm, no POST', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: { current: V('a', 'V1'), history: [V('a', 'V1')] } }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ProgramTermsSection slug="deoleo" />);
    await screen.findByTestId('program-terms-current');
    fireEvent.change(screen.getByPlaceholderText('e.g. V2'), { target: { value: 'v1' } });
    fireEvent.change(screen.getByLabelText('Terms PDF'), { target: { files: [pdf()] } });
    fireEvent.click(screen.getByRole('button', { name: /^upload$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/"V1" already exists/);
    expect(screen.queryByTestId('program-terms-confirm')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('PTS-5b: API refusal → its message (incl. any storage warning) is shown; current unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? json({ success: false, error: 'The upload failed and nothing was saved — please try again. Warning: the uploaded file could not be removed from storage (k) — please tell the tech team.' }, 500)
        : json({ success: true, data: { current: V('a', 'V1'), history: [V('a', 'V1')] } })));
    render(<ProgramTermsSection slug="deoleo" />);
    await screen.findByTestId('program-terms-current');
    fireEvent.change(screen.getByPlaceholderText('e.g. V2'), { target: { value: 'V2' } });
    fireEvent.change(screen.getByLabelText('Terms PDF'), { target: { files: [pdf()] } });
    fireEvent.click(screen.getByRole('button', { name: /^upload$/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, publish V2' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/nothing was saved.*Warning: the uploaded file could not be removed/));
    expect(screen.getByTestId('program-terms-current')).toHaveTextContent('Current: V1');
  });
});
