'use client';

/**
 * Bajaj Sub-D — the signed ASM declaration on the KYC detail pages (admin / Gifsy review AND sales — owner 2027-01-02;
 * platform/docs/plans/SUBSTOCKIST-KYC.md §5.7). Renders the signed document as stored (server snapshot), who signed
 * it, when, where, the OTP mark and the text fingerprint, plus View / Download of the server-built PDF
 * (the ASM_DECLARATION entry of documents[]). Never a link it doesn't have; every "not signed" state is said loudly.
 */

import { AlertTriangle, CheckCircle, Clock, Download, ExternalLink, ShieldCheck } from 'lucide-react';
import { AsmDeclarationView } from '@/components/kyc/asm-declaration-view';
import { usablePdfUrl, type ApproverDeclarationRecordView } from '@/lib/asm-declaration';
import { downloadDocument, openDocument } from '@/lib/open-document';

const fmtIst = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : null;

interface Props {
  decl: ApproverDeclarationRecordView;
  /** The ASM_DECLARATION document's view URL (from documents[]), or null. */
  pdfUrl: string | null;
  /** Show the full signed text (collapsed) — default true. */
  showDocument?: boolean;
}

export function ApproverDeclarationRecord({ decl, pdfUrl, showDocument = true }: Props) {
  const url = usablePdfUrl(pdfUrl);
  return (
    <div data-testid="approver-declaration-record" className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h2 className="text-sm font-semibold text-gray-800 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[var(--brand-primary)]" /> ASM Declaration (Sub-D)
        </h2>
        {decl.signed ? (
          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 flex items-center gap-1">
            <CheckCircle className="w-3 h-3" /> Signed
          </span>
        ) : decl.passedWithoutDeclaration ? (
          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700 flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" /> Not on file
          </span>
        ) : (
          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 flex items-center gap-1">
            <Clock className="w-3 h-3" /> Not signed yet
          </span>
        )}
      </div>

      {decl.signed ? (
        <>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
            <div className="flex gap-2"><dt className="text-gray-500 w-24 shrink-0">Signed by</dt><dd className="text-gray-800 font-medium" data-testid="approver-decl-signer">{decl.approverName ?? '—'}</dd></div>
            <div className="flex gap-2"><dt className="text-gray-500 w-24 shrink-0">Designation</dt><dd className="text-gray-800">{decl.approverDesignation ?? '—'}{decl.approverEmployeeCode ? ` · ${decl.approverEmployeeCode}` : ''}</dd></div>
            <div className="flex gap-2"><dt className="text-gray-500 w-24 shrink-0">Signed at</dt><dd className="text-gray-800">{fmtIst(decl.signedAt) ?? '—'}</dd></div>
            <div className="flex gap-2">
              <dt className="text-gray-500 w-24 shrink-0">Place</dt>
              <dd className="text-gray-800" data-testid="approver-decl-place-value">
                {decl.place ?? '—'}
                {decl.placeSource ? (
                  <span className="text-gray-500">
                    {' '}(
                    {decl.placeSource === 'GPS'
                      ? 'from GPS'
                      : decl.placeGpsCity
                        ? `typed — GPS suggested ${decl.placeGpsCity}`
                        : decl.placeGpsFix
                          ? 'typed — no city found from GPS'
                          : 'typed — location unavailable'}
                    )
                  </span>
                ) : null}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-gray-500 w-24 shrink-0">OTP</dt>
              <dd data-testid="approver-decl-otp-verified" className={decl.otpVerifiedAt ? 'text-emerald-700 font-medium' : 'text-gray-500'}>
                {decl.otpVerifiedAt ? `Verified on the approver’s mobile · ${fmtIst(decl.otpVerifiedAt)}` : 'OTP verification not recorded'}
              </dd>
            </div>
            {decl.textHash && (
              <div className="flex gap-2 sm:col-span-2">
                <dt className="text-gray-500 w-24 shrink-0">Fingerprint</dt>
                <dd className="text-gray-600 font-mono text-[10.5px] break-all" data-testid="approver-decl-hash">{decl.textHash}</dd>
              </div>
            )}
          </dl>

          <div className="flex items-center gap-2 flex-wrap">
            {url ? (
              <>
                {/* Buttons, not <a href>: the PDF arrives as a data: URL, which browsers refuse to open as a tab
                    (a blank page). The shared helper converts it to a blob: URL first. */}
                <button type="button" onClick={() => openDocument(url)} data-testid="approver-decl-pdf-view"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50">
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden /> View signed PDF
                </button>
                <button type="button" onClick={() => downloadDocument(url, 'asm-declaration.pdf')} data-testid="approver-decl-pdf-download"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50">
                  <Download className="w-3.5 h-3.5" aria-hidden /> Download
                </button>
              </>
            ) : (
              <p data-testid="approver-decl-pdf-missing" className="text-xs text-amber-700">
                The signed PDF couldn&apos;t be loaded right now — reload the page to try again.
              </p>
            )}
          </div>

          {showDocument && decl.document && (
            <details className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
              <summary className="text-xs text-gray-600 cursor-pointer">Declaration (as signed)</summary>
              <div className="mt-2"><AsmDeclarationView doc={decl.document} signed /></div>
            </details>
          )}
        </>
      ) : decl.passedWithoutDeclaration ? (
        <p data-testid="approver-decl-not-on-file" className="text-xs text-red-700">
          This Sub-D KYC reached Gifsy without an ASM declaration — it passed the manager approval step before the
          declaration was required.
        </p>
      ) : (
        <p className="text-xs text-gray-600">
          The Area Sales Manager (or the live approver in their place) signs this declaration with an OTP when they approve.
        </p>
      )}
    </div>
  );
}
