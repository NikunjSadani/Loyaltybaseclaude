'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle, ExternalLink, FileText, Loader2, Upload } from 'lucide-react';
import { api } from '@/lib/api-client';

/**
 * Gifsy console → Clients → <client> → "Programme Terms & Conditions" (owner request 2026-12-14, tenant-scoped).
 * Upload the client's programme T&C as a PDF with a version label. The newest upload is what the sales KYC consent
 * ("Read the Terms & Conditions (PDF)" under the consent checkbox) and the partner profile row open, and its version is
 * written into each KYC consent record. Older versions are kept (history) so past consents stay traceable.
 * GIFSY_ADMIN only (API-enforced; the page renders this section only for the owner).
 * GET/POST /api/gifsy/clients/:slug/program-terms · GET …/program-terms/:id/file (View).
 * See platform/docs/plans/PROGRAM-TERMS.md.
 */

export const PROGRAM_TERMS_MAX_BYTES = 10 * 1024 * 1024;
const LABEL_MAX = 20;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

interface TermsVersion {
  id: string;
  versionLabel: string;
  originalName: string;
  sizeBytes: number;
  uploadedAt: string;
  uploadedByName: string | null;
  viewUrl: string;
}
interface TermsState {
  current: TermsVersion | null;
  history: TermsVersion[];
}

const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fmtDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};
/** Only follow our own console route. */
const safeView = (url: string) => (url.startsWith('/api/gifsy/clients/') ? url : undefined);

/** Client-side checks (the API re-checks everything; these just answer faster). Returns an error or null. */
export function programTermsUploadProblem(file: File | null, label: string): string | null {
  const l = label.trim();
  if (!l) return 'Enter a version label for this document (for example "V2").';
  if (l.length > LABEL_MAX) return `The version label is too long (max ${LABEL_MAX} characters).`;
  if (!LABEL_RE.test(l)) return 'The version label may use only letters, numbers, spaces, dot, dash and underscore.';
  if (!file) return 'Choose the PDF to upload.';
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (!isPdf) return 'Only PDF files are accepted (phones cannot open Word documents). Save the terms as PDF first.';
  if (file.size === 0) return 'The file is empty.';
  if (file.size > PROGRAM_TERMS_MAX_BYTES) return 'The PDF is too large — the limit is 10 MB.';
  return null;
}

export function ProgramTermsSection({ slug, clientName }: { slug: string; clientName?: string }) {
  const who = clientName?.trim() || slug;
  const [state, setState] = useState<TermsState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Two-step: Upload validates, then asks to confirm (it goes live immediately for every user of the client).
  const [confirming, setConfirming] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const base = `/api/gifsy/clients/${encodeURIComponent(slug)}/program-terms`;

  const load = useCallback(async () => {
    setLoadError(null);
    const res = await api.get<TermsState>(base);
    if (res.success && res.data) setState(res.data);
    else setLoadError(res.success ? 'Could not load the programme terms.' : res.error || 'Could not load the programme terms.');
  }, [base]);

  useEffect(() => { void load(); }, [load]);

  const askConfirm = () => {
    setDone(null);
    const problem = programTermsUploadProblem(file, label);
    if (problem) { setError(problem); setConfirming(false); return; }
    const clash = (state?.history ?? []).find((h) => h.versionLabel.toLowerCase() === label.trim().toLowerCase());
    if (clash) {
      setError(`Version "${clash.versionLabel}" already exists for this client. Use a new version label.`);
      setConfirming(false);
      return;
    }
    setError(null);
    setConfirming(true);
  };

  const upload = async () => {
    setConfirming(false);
    setDone(null);
    const problem = programTermsUploadProblem(file, label);
    if (problem) { setError(problem); return; }
    setError(null);
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file as File);
      fd.append('versionLabel', label.trim());
      // Do NOT set Content-Type — the browser sets the multipart boundary. Auth = the session cookie.
      const res = await fetch(base, { method: 'POST', body: fd });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.success || !j.data) {
        setError(j?.error || j?.message || `Upload failed (HTTP ${res.status}). Nothing was changed.`);
        return;
      }
      setState(j.data as TermsState);
      setDone(`Version ${label.trim()} is now live for ${who}.`);
      setLabel('');
      setFile(null);
      if (inputRef.current) inputRef.current.value = '';
    } catch {
      setError('Network error — the upload did not complete. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  const current = state?.current ?? null;
  const older = (state?.history ?? []).filter((h) => h.id !== current?.id);

  return (
    <div className="pt-2 space-y-4" data-testid="program-terms-section">
      <p className="text-xs text-white/40">
        The PDF opened by “Read the Terms &amp; Conditions (PDF)” under the sales KYC consent and by “Terms &amp;
        Conditions” on the partner profile. Each KYC consent records the version the outlet owner was shown. With no
        document, both screens stay exactly as they were.
      </p>

      {loadError && (
        <p role="alert" className="flex items-center gap-1.5 text-xs text-red-400">
          <AlertCircle className="w-3.5 h-3.5" /> {loadError}
          <button type="button" onClick={() => void load()} className="underline ml-1">Retry</button>
        </p>
      )}

      {!state && !loadError && (
        <p className="flex items-center gap-1.5 text-xs text-white/40"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading…</p>
      )}

      {state && (
        current ? (
          <div className="rounded-xl border border-white/10 p-3 flex items-start justify-between gap-3" data-testid="program-terms-current">
            <div className="min-w-0">
              <p className="text-sm font-medium text-white flex items-center gap-1.5">
                <FileText className="w-4 h-4 text-white/50" /> Current: {current.versionLabel}
              </p>
              <p className="text-xs text-white/50 truncate" title={current.originalName}>{current.originalName} · {fmtSize(current.sizeBytes)}</p>
              <p className="text-xs text-white/40">Uploaded {fmtDate(current.uploadedAt)}{current.uploadedByName ? ` by ${current.uploadedByName}` : ''}</p>
            </div>
            <a
              href={safeView(current.viewUrl)}
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 inline-flex items-center gap-1 text-xs text-sky-400 hover:text-sky-300 hover:underline"
            >
              View <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        ) : (
          <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2" data-testid="program-terms-none">
            No programme terms uploaded — the KYC consent and partner profile “Terms &amp; Conditions” do not open any document yet.
          </p>
        )
      )}

      <div className="rounded-xl border border-white/10 p-3 space-y-2">
        <p className="text-sm font-medium text-white">{current ? 'Upload a new version' : 'Upload the terms'}</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs text-white/60">
            Version label
            <input
              type="text"
              value={label}
              maxLength={LABEL_MAX}
              placeholder="e.g. V2"
              onChange={(e) => { setLabel(e.target.value); setError(null); setDone(null); setConfirming(false); }}
              className="w-32 rounded-lg bg-white/5 border border-white/10 px-2 py-1.5 text-sm text-white placeholder:text-white/30 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-white/60">
            PDF (max 10 MB)
            <input
              ref={inputRef}
              type="file"
              accept="application/pdf,.pdf"
              aria-label="Terms PDF"
              onChange={(e) => { setFile(e.target.files?.[0] ?? null); setError(null); setDone(null); setConfirming(false); }}
              className="text-xs text-white/70 file:mr-2 file:rounded-md file:border-0 file:bg-white/10 file:px-2 file:py-1 file:text-white/80"
            />
          </label>
          <button
            type="button"
            onClick={askConfirm}
            disabled={uploading || confirming}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white/5 border border-white/10 text-white/80 text-xs font-medium rounded-lg hover:text-white transition-colors disabled:opacity-50"
          >
            {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
            {uploading ? 'Uploading…' : 'Upload'}
          </button>
        </div>
        {confirming && (
          <div role="alertdialog" aria-labelledby="program-terms-confirm-text" data-testid="program-terms-confirm" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-2">
            <p id="program-terms-confirm-text" className="text-xs text-amber-200">
              Version <strong>{label.trim()}</strong> ({file?.name}) goes live <strong>immediately</strong> for all users of{' '}
              <strong>{who}</strong>: the sales KYC consent and the partner profile will open this PDF, and every new KYC
              consent will record this version.{current ? ` It replaces ${current.versionLabel}.` : ''} This cannot be undone (a later upload replaces it).
            </p>
            <div className="flex gap-2">
              <button type="button" onClick={() => void upload()} className="px-3 py-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 text-xs font-medium text-amber-100 hover:bg-amber-500/30">
                Yes, publish {label.trim()}
              </button>
              <button type="button" onClick={() => setConfirming(false)} className="px-3 py-1.5 rounded-lg border border-white/10 text-xs text-white/70 hover:text-white">
                Cancel
              </button>
            </div>
          </div>
        )}
        {current && <p className="text-[11px] text-white/30">The new version replaces the current one for everyone immediately; earlier versions stay listed below.</p>}
        {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
        {done && <p role="status" className="flex items-center gap-1.5 text-xs text-green-400"><CheckCircle className="w-3.5 h-3.5" /> {done}</p>}
      </div>

      {older.length > 0 && (
        <div className="space-y-1" data-testid="program-terms-history">
          <p className="text-xs font-semibold uppercase tracking-wide text-white/40">Earlier versions</p>
          {older.map((v) => (
            <div key={v.id} className="flex items-center justify-between gap-3 text-xs text-white/50">
              <span className="truncate">{v.versionLabel} · {v.originalName} · {fmtDate(v.uploadedAt)}{v.uploadedByName ? ` · ${v.uploadedByName}` : ''}</span>
              <a href={safeView(v.viewUrl)} target="_blank" rel="noopener noreferrer" className="shrink-0 text-sky-400 hover:underline">View</a>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
