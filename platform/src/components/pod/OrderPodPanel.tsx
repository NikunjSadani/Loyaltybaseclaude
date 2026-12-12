'use client';

/**
 * Proof-of-delivery (POD) panel for ONE redemption order (owner-approved 2026-11-30, every client).
 *
 * Used on:
 *  - Gift Dispatch order page (/admin/gift-orders/[id]) and the Redemption orders list (/admin/gifts → Fulfilment)
 *    → `audience="portal"`: Gifsy ops upload + remove; a client admin sees the same list read-only (the server says
 *    which via canUpload / canRemove — this panel never decides access on its own).
 *  - Vendor order page (/vendor/orders/[id]) → `audience="vendor"`: upload + view on the vendor's own order, while the
 *    privacy window is open.
 *
 * Files: PDF / JPG / PNG, ≤ 10 MB each, up to 5 per order. Uploads go ONE FILE PER REQUEST, in order (a multi-file
 * body can exceed the Next proxy's body cap), with a per-file progress bar; every refused / failed file is listed by
 * name with the server's reason. Nothing is silent: a load error, the cap, the order status and the privacy window are
 * all shown in words.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { FileText, Image as ImageIcon, Loader2, Trash2, UploadCloud, ExternalLink, AlertTriangle, Link2 } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { readJsonSafe, responseErrorMessage, serverErrorText, networkErrorMessage } from '@/lib/safe-response';
import {
  POD_ACCEPT,
  POD_ALLOWED_TYPES,
  POD_MAX_BYTES,
  type PodFile,
  type PodList,
  podFileUrl,
  podListUrl,
  podRemoveUrl,
  fmtPodSize,
  type PodAudience,
} from '@/lib/pod';
import { formatISTDateTime } from '@/lib/ist-date';
import { expectedIdentityHeaders } from '@/lib/page-identity';
import { noteIdentityResponse } from '@/lib/page-identity-fetch';

/** One upload attempt's outcome. `unsure` = the response was lost (the file may have landed). */
export interface UploadOutcome {
  ok: boolean;
  status: number;
  json: unknown;
  networkError?: boolean;
}

/** Sends ONE file (multipart field `files`) and reports upload progress 0–100. Injectable for tests. */
export type PodUploader = (
  url: string,
  file: File,
  onProgress: (pct: number) => void,
  signal: AbortSignal,
) => Promise<UploadOutcome>;

/** Default uploader: XMLHttpRequest (fetch has no upload-progress events). Cookie session, same origin. */
export const xhrUploader: PodUploader = (url, file, onProgress, signal) =>
  new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    for (const [k, v] of Object.entries(expectedIdentityHeaders())) xhr.setRequestHeader(k, v);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
    };
    const parse = (): unknown => {
      try {
        return xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        return null;
      }
    };
    xhr.onload = () => {
      // A stale tab's upload refused because this browser's sign-in changed → the full-screen notice (as for fetch).
      noteIdentityResponse({ status: xhr.status, headers: { get: (n: string) => xhr.getResponseHeader(n) } }, { background: false, url });
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, json: parse() });
    };
    xhr.onerror = () => resolve({ ok: false, status: 0, json: null, networkError: true });
    xhr.onabort = () => resolve({ ok: false, status: 0, json: null, networkError: true });
    signal.addEventListener('abort', () => xhr.abort());
    const fd = new FormData();
    fd.append('files', file);
    xhr.send(fd);
  });

interface Failure {
  name: string;
  reason: string;
  /** The outcome is unknown (network / 5xx) — it may have been saved. */
  unsure: boolean;
}

const UNSURE_NOTE = 'It may or may not have been saved — check the list below before uploading it again.';
const REJECTED_NOTE = "It wasn't saved.";

export function OrderPodPanel({
  orderId,
  audience,
  uploader = xhrUploader,
  onChanged,
  refreshKey,
  onUploadingChange,
}: {
  orderId: string;
  audience: PodAudience;
  uploader?: PodUploader;
  /** Told after a successful upload / removal (e.g. so a list can drop its "No POD" badge). */
  onChanged?: (list: PodList) => void;
  /** Change it (e.g. the order's status) to re-read the list — canUpload / the reason follow the order. */
  refreshKey?: string | number;
  /** Told when an upload run starts / ends (a parent keeps the panel open meanwhile). */
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const [list, setList] = useState<PodList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<{ index: number; total: number; name: string; pct: number } | null>(null);
  // Screen-reader announcement: per-file START and FINISH only (never every percent step).
  const [announce, setAnnounce] = useState('');
  const [preError, setPreError] = useState<string | null>(null);
  const [summary, setSummary] = useState<{ text: string; failures: Failure[] } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<PodFile | null>(null);
  const [removeReason, setRemoveReason] = useState('');
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);
  const onUploadingRef = useRef(onUploadingChange);
  useEffect(() => {
    onUploadingRef.current = onUploadingChange;
  }, [onUploadingChange]);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const hintId = useId();
  const reasonId = useId();

  useEffect(() => {
    mountedRef.current = true;
    // On unmount an in-progress upload run is NOT aborted: the remaining files keep uploading, and if any file
    // fails or cannot be confirmed the person is told in a dialog (handleFiles) — a file is never lost silently.
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Leaving mid-upload would drop the remaining files — warn.
  useEffect(() => {
    if (!uploading) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [uploading]);

  const load = useCallback(async (): Promise<PodList | null> => {
    setLoading(true);
    try {
      const res = await fetch(podListUrl(audience, orderId));
      const json = await readJsonSafe<{ success?: boolean; data?: PodList }>(res);
      if (!mountedRef.current) return null;
      if (res.ok && json?.data) {
        setList(json.data);
        setLoadError(null);
        return json.data;
      }
      // A real failure (403 / 404 / 500 / proxy) must never look like "no files".
      setLoadError(serverErrorText(json) ?? `Couldn't load proof of delivery (HTTP ${res.status}).`);
      return null;
    } catch {
      if (mountedRef.current) setLoadError("Couldn't load proof of delivery (network error).");
      return null;
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [audience, orderId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const used = list?.files.length ?? 0;
  const max = list?.maxFiles ?? 5;
  const room = Math.max(0, max - used);
  const canUpload = !!list?.canUpload && !uploading;
  // Who uploads here: Gifsy ops (the server marks them with canRemove) and the fulfilling vendor. A client admin's
  // list is read-only — no upload control at all.
  const isUploader = audience === 'vendor' || !!list?.canRemove;

  async function handleFiles(fileList: FileList | null) {
    if (abortRef.current) return;
    setPreError(null);
    setSummary(null);
    const files = Array.from(fileList ?? []);
    if (inputRef.current) inputRef.current.value = '';
    if (files.length === 0 || !list) return;

    // Quick checks before sending (the server re-checks every file by its bytes regardless).
    if (files.length > room) {
      setPreError(
        room === 0
          ? `This order already has ${max} files — the most allowed.`
          : `You chose ${files.length} files but only ${room} more can be added (${used} of ${max} used). Nothing was uploaded.`,
      );
      return;
    }
    for (const f of files) {
      if (f.size > POD_MAX_BYTES) {
        setPreError(`"${f.name}" is larger than 10 MB. Nothing was uploaded.`);
        return;
      }
      if (f.type && !POD_ALLOWED_TYPES.has(f.type)) {
        setPreError(`"${f.name}" is not a PDF, JPG or PNG file. Nothing was uploaded.`);
        return;
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setUploading(true);
    onUploadingRef.current?.(true);
    const failures: Failure[] = [];
    let done = 0;
    const say = (t: string) => {
      if (mountedRef.current) setAnnounce(t);
    };
    try {
      for (let i = 0; i < files.length; i++) {
        if (controller.signal.aborted) return;
        const f = files[i];
        if (mountedRef.current) setProgress({ index: i, total: files.length, name: f.name, pct: 0 });
        say(`Uploading ${i + 1} of ${files.length}: ${f.name}`);
        const onPct = (pct: number) => {
          if (mountedRef.current) setProgress((p) => (p && p.index === i ? { ...p, pct } : p));
        };
        let out = await uploader(podListUrl(audience, orderId), f, onPct, controller.signal);
        // XHR bypasses the app's fetch-level silent session refresh: on a 401 (access token lapsed mid-run)
        // make one ordinary fetch (which renews the session) and retry this file once.
        if (out.status === 401 && !controller.signal.aborted) {
          await fetch(podListUrl(audience, orderId)).catch(() => null);
          if (controller.signal.aborted) return;
          out = await uploader(podListUrl(audience, orderId), f, onPct, controller.signal);
        }
        if (controller.signal.aborted) return;
        if (out.ok) {
          done++;
          say(`${f.name} uploaded (${i + 1} of ${files.length}).`);
          continue;
        }
        if (out.networkError) {
          failures.push({ name: f.name, reason: networkErrorMessage(UNSURE_NOTE), unsure: true });
          say(`${f.name} may not have uploaded (${i + 1} of ${files.length}).`);
          continue;
        }
        const definite = out.status >= 400 && out.status < 500;
        failures.push({
          name: f.name,
          reason: responseErrorMessage({ status: out.status }, out.json, definite ? REJECTED_NOTE : UNSURE_NOTE),
          unsure: !definite,
        });
        say(`${f.name} was not uploaded (${i + 1} of ${files.length}).`);
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      onUploadingRef.current?.(false);
      if (!mountedRef.current && failures.length > 0) {
        // The panel was closed / the page moved on while uploading: still never silent.
        window.alert(
          `Proof of delivery — ${done} of ${files.length} file(s) uploaded. Not uploaded (or not confirmed):\n` +
            failures.map((x) => `• ${x.name}: ${x.reason}`).join('\n'),
        );
      }
      if (!controller.signal.aborted && mountedRef.current) {
        setProgress(null);
        setUploading(false);
        const fresh = await load();
        if (fresh && done > 0) onChangedRef.current?.(fresh);
        const rejected = failures.filter((x) => !x.unsure).length;
        const unsure = failures.length - rejected;
        let text = `Uploaded ${done} of ${files.length} file${files.length === 1 ? '' : 's'}.`;
        if (rejected) text += ` ${rejected} ${rejected === 1 ? "wasn't" : "weren't"} saved.`;
        if (unsure) text += ` ${unsure} may or may not have been saved — check the list before trying again.`;
        setSummary({ text, failures });
      }
    }
  }

  async function doRemove() {
    if (!confirmRemove) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const res = await fetch(podRemoveUrl(orderId, confirmRemove.id), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(removeReason.trim() ? { reason: removeReason.trim() } : {}),
      });
      const json = await readJsonSafe<{ data?: PodList }>(res);
      if (!res.ok) {
        setRemoveError(responseErrorMessage(res, json, 'Refresh to check whether it was removed.'));
        return;
      }
      setConfirmRemove(null);
      setRemoveReason('');
      const fresh = json?.data ?? (await load());
      if (fresh) {
        setList(fresh);
        onChangedRef.current?.(fresh);
      }
      // The removed file's button is gone — move focus to the panel heading once the dialog has closed.
      setTimeout(() => headingRef.current?.focus(), 0);
    } catch {
      setRemoveError(networkErrorMessage('Refresh to check whether it was removed.'));
    } finally {
      if (mountedRef.current) setRemoving(false);
    }
  }

  return (
    <section
      aria-labelledby={headingId}
      className="bg-white border border-gray-200 rounded-xl p-5 space-y-3"
      data-testid="pod-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className="text-xs font-semibold text-gray-700 focus:outline-none">
            Proof of delivery
            {list && (
              <span className="ml-1.5 font-normal text-gray-400" data-testid="pod-count">
                ({used} of {max})
              </span>
            )}
          </h2>
          {list?.noPod && (
            <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700" data-testid="pod-none-flag">
              <AlertTriangle className="w-3 h-3" aria-hidden /> Delivered — no proof of delivery yet
            </p>
          )}
        </div>
        {isUploader && list && !list.piiWithheld && (
          <label
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold focus-within:ring-2 focus-within:ring-[var(--brand-primary)]/40 ${
              canUpload ? 'bg-[var(--brand-primary)] text-white cursor-pointer hover:opacity-90' : 'bg-gray-100 text-gray-400 cursor-not-allowed'
            }`}
          >
            {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden /> : <UploadCloud className="w-3.5 h-3.5" aria-hidden />}
            {uploading && progress ? `Uploading ${progress.index + 1} of ${progress.total}…` : 'Upload files'}
            <input
              ref={inputRef}
              type="file"
              accept={POD_ACCEPT}
              multiple
              disabled={!canUpload}
              aria-describedby={hintId}
              onChange={(e) => void handleFiles(e.target.files)}
              className="sr-only"
              data-testid="pod-input"
            />
          </label>
        )}
      </div>

      <p id={hintId} className="text-[11px] text-gray-400">
        PDF, JPG or PNG · up to 10&nbsp;MB each · up to {max} files per order. Optional — an order can be marked
        delivered without it.
        {list && !isUploader && <> View only — Gifsy or the fulfilment partner adds proof of delivery.</>}
        {audience === 'vendor' && list && !list.piiWithheld && <> Contact Gifsy to remove a wrong file.</>}
      </p>

      {isUploader && list && !list.piiWithheld && !list.canUpload && list.uploadBlockedReason && (
        <p className="text-xs text-gray-600 rounded-lg bg-gray-50 px-3 py-2" data-testid="pod-blocked">
          {list.uploadBlockedReason}
        </p>
      )}

      {preError && (
        <p role="alert" className="rounded-lg bg-red-50 text-red-700 text-xs px-3 py-2" data-testid="pod-error">
          {preError}
        </p>
      )}

      {/* Always mounted so screen readers announce it; it changes only when a file STARTS or FINISHES. */}
      <p aria-live="polite" data-testid="pod-announce" className="sr-only">
        {announce}
      </p>
      <div data-testid="pod-progress" className={progress ? 'space-y-1' : 'hidden'}>
        {progress && (
          <>
            <p className="text-xs text-gray-600" aria-hidden="true">
              Uploading {progress.index + 1} of {progress.total}: {progress.name} — {progress.pct}%
            </p>
            <div
              role="progressbar"
              aria-label={`Uploading ${progress.name}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress.pct}
              className="h-1.5 w-full rounded-full bg-gray-100 overflow-hidden"
            >
              <div className="h-full bg-[var(--brand-primary)] transition-[width]" style={{ width: `${progress.pct}%` }} />
            </div>
          </>
        )}
      </div>

      {summary && (
        <div
          role={summary.failures.length ? 'alert' : 'status'}
          data-testid="pod-summary"
          className={`rounded-lg text-xs px-3 py-2 ${summary.failures.length ? 'bg-amber-50 text-amber-800' : 'bg-green-50 text-green-700'}`}
        >
          <p>{summary.text}</p>
          {summary.failures.length > 0 && (
            <ul className="mt-1 list-disc pl-4 space-y-0.5">
              {summary.failures.map((f, i) => (
                <li key={`${f.name}-${i}`} data-unsure={f.unsure ? 'true' : 'false'}>
                  <span className="font-medium">{f.name}</span>: {f.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {loading && !list ? (
        <p className="text-xs text-gray-400 flex items-center gap-2" data-testid="pod-loading">
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden /> Loading proof of delivery…
        </p>
      ) : loadError ? (
        <div role="alert" className="text-xs text-red-700 flex flex-wrap items-center gap-2" data-testid="pod-load-error">
          <span>{loadError}</span>
          <button type="button" onClick={() => void load()} className="underline font-medium hover:no-underline">
            Retry
          </button>
        </div>
      ) : list?.piiWithheld ? (
        <p className="text-xs text-gray-500" data-testid="pod-withheld">
          {list.uploadBlockedReason}
        </p>
      ) : list ? (
        <>
          {list.files.length === 0 ? (
            <p className="text-xs text-gray-400" data-testid="pod-empty">
              No proof-of-delivery files uploaded yet.
            </p>
          ) : (
            <ul className="divide-y divide-gray-100 border border-gray-100 rounded-lg" data-testid="pod-files">
              {list.files.map((f) => (
                <li key={f.id} className="flex items-center gap-3 px-3 py-2" data-testid="pod-file">
                  {f.contentType.startsWith('image/') ? (
                    <ImageIcon className="w-4 h-4 text-gray-400 shrink-0" aria-hidden />
                  ) : (
                    <FileText className="w-4 h-4 text-gray-400 shrink-0" aria-hidden />
                  )}
                  <div className="min-w-0 flex-1">
                    <a
                      href={podFileUrl(audience, f.id)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs font-medium text-[var(--brand-primary)] hover:underline break-all inline-flex items-center gap-1"
                    >
                      {f.fileName}
                      <ExternalLink className="w-3 h-3 shrink-0" aria-hidden />
                      <span className="sr-only"> (opens in a new tab{f.contentType === 'application/pdf' ? ' — downloads the PDF' : ''})</span>
                    </a>
                    <p className="text-[10px] text-gray-400">
                      {fmtPodSize(f.sizeBytes)} · {f.uploadedBy} · {formatISTDateTime(f.createdAt)}
                    </p>
                  </div>
                  {list.canRemove && (
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmRemove(f);
                        setRemoveError(null);
                        setRemoveReason('');
                      }}
                      className="p-1.5 rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-red-400"
                      aria-label={`Remove ${f.fileName}`}
                      data-testid="pod-remove"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {list.legacyPodUrl && (
            <p className="text-xs text-gray-600 flex items-center gap-1.5" data-testid="pod-legacy">
              <Link2 className="w-3.5 h-3.5 text-gray-400" aria-hidden />
              Earlier proof link (typed in before uploads):{' '}
              {/^https?:\/\//i.test(list.legacyPodUrl) ? (
                <a href={list.legacyPodUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--brand-primary)] hover:underline break-all">
                  {list.legacyPodUrl}
                </a>
              ) : (
                <span className="break-all">{list.legacyPodUrl}</span>
              )}
            </p>
          )}
        </>
      ) : null}

      <Modal
        open={confirmRemove !== null}
        onOpenChange={(o) => {
          if (!o && !removing) setConfirmRemove(null);
        }}
        title="Remove this proof of delivery?"
        description={confirmRemove ? `"${confirmRemove.fileName}" will no longer be shown or linked. The removal is recorded; the stored file is kept for audit.` : undefined}
      >
        <div className="space-y-3">
          <div className="space-y-1">
            <label htmlFor={reasonId} className="text-xs font-medium text-gray-700">
              Reason (optional)
            </label>
            <input
              id={reasonId}
              value={removeReason}
              onChange={(e) => setRemoveReason(e.target.value)}
              maxLength={500}
              placeholder="e.g. wrong order's photo"
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
            />
          </div>
          {removeError && (
            <p role="alert" className="text-xs text-red-700">
              {removeError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmRemove(null)}
              disabled={removing}
              className="text-xs px-4 py-2 rounded-lg border border-gray-300 text-gray-700 font-semibold hover:bg-gray-50 disabled:opacity-50"
            >
              Keep
            </button>
            <button
              type="button"
              onClick={() => void doRemove()}
              disabled={removing}
              aria-busy={removing}
              data-testid="pod-remove-confirm"
              className="inline-flex items-center gap-1.5 text-xs px-4 py-2 rounded-lg bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
            >
              {removing && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden />}
              Remove
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}

/** The list badge for a Delivered physical gift with no proof of delivery (a flag — never an error). */
export function NoPodBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-block text-[10px] font-bold px-1.5 py-0.5 rounded-full border bg-amber-50 text-amber-700 border-amber-200 ${className}`}
      data-testid="no-pod-badge"
      title="Delivered, but no proof of delivery has been uploaded"
    >
      No POD
    </span>
  );
}
