/// <reference types="vitest/globals" />
/**
 * Gifsy console → client → "Programme Terms & Conditions" (owner request 2026-12-14).
 *   PTS-1 none uploaded → loud "No programme terms uploaded" note.
 *   PTS-2 current + history with View links (console route).
 *   PTS-3 client validation: missing label / non-PDF / > 10 MB → clear error, NO request.
 *   PTS-4 upload → multipart POST (file + versionLabel) → new current shown + success note.
 *   PTS-5 API refusal (409 duplicate label) → the API's message is shown; nothing changes.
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
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Only PDF/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the initial GET only
  });

  it('PTS-4: upload → multipart POST, then the new version is current', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? json({ success: true, data: { current: V('n', 'V1'), history: [V('n', 'V1')] } }, 201)
        : json({ success: true, data: { current: null, history: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ProgramTermsSection slug="deoleo" />);
    await screen.findByTestId('program-terms-none');
    fireEvent.change(screen.getByPlaceholderText('e.g. V2'), { target: { value: ' V1 ' } });
    fireEvent.change(screen.getByLabelText('Terms PDF'), { target: { files: [pdf()] } });
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    expect(await screen.findByTestId('program-terms-current')).toHaveTextContent('Current: V1');
    expect(screen.getByRole('status')).toHaveTextContent('Version V1 is now live');
    const post = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST')!;
    expect(post[0]).toBe('/api/gifsy/clients/deoleo/program-terms');
    const fd = post[1]!.body as FormData;
    expect(fd.get('versionLabel')).toBe('V1');
    expect((fd.get('file') as File).name).toBe('terms.pdf');
  });

  it('PTS-5: API refusal → its message is shown', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? json({ success: false, error: 'Version "V1" already exists for this client. Use a new version label.' }, 409)
        : json({ success: true, data: { current: V('a', 'V1'), history: [V('a', 'V1')] } })));
    render(<ProgramTermsSection slug="deoleo" />);
    await screen.findByTestId('program-terms-current');
    fireEvent.change(screen.getByPlaceholderText('e.g. V2'), { target: { value: 'V1' } });
    fireEvent.change(screen.getByLabelText('Terms PDF'), { target: { files: [pdf()] } });
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/already exists/));
    expect(screen.getByTestId('program-terms-current')).toHaveTextContent('Current: V1');
  });
});
