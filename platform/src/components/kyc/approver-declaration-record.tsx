'use client';

/**
 * Sub-Stockist KYC — the signed ASM-level declaration on the Gifsy review / CLIENT_ADMIN KYC detail
 * (platform/docs/plans/SUBSTOCKIST-KYC.md §5.6–§5.7). The server sends the restricted keys (text, otpVerifiedAt,
 * signatureViewUrl, pdfDocumentId) and the ASM_DECLARATION document ONLY to Gifsy operators + the tenant's
 * CLIENT_ADMIN; this card renders whatever arrived and never a link it doesn't have (no broken links).
 */

import { CheckCircle, Clock, Download, ExternalLink, ShieldCheck } from 'lucide-react';

export interface ApproverDeclarationAdminView {
  required: boolean;
  signed: boolean;
  signedAt: string | null;
  approverName: string | null;
  approverLevelName: string | null;
  text: string | null;
  otpVerifiedAt: string | null;
  signatureViewUrl: string | null;
  pdfDocumentId: string | null;
}

export function parseApproverDeclarationAdmin(v: unknown): ApproverDeclarationAdminView | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x : null);
  return {
    required: o.required === true,
    signed: o.signed === true,
    signedAt: str(o.signedAt),
    approverName: str(o.approverName),
    approverLevelName: str(o.approverLevelName),
    text: str(o.text),
    otpVerifiedAt: str(o.otpVerifiedAt),
    signatureViewUrl: str(o.signatureViewUrl),
    pdfDocumentId: str(o.pdfDocumentId),
  };
}

const fmtIst = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : null;

/** A usable link for the PDF: an http(s) signed URL or an inline data: URL — never a placeholder / raw GCS path. */
function usableUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  return /^https?:\/\//i.test(u) || /^data:application\/pdf/i.test(u) ? u : null;
}

interface Props {
  decl: ApproverDeclarationAdminView;
  /** The ASM_DECLARATION document's view URL (from documents[]), or null. */
  pdfUrl: string | null;
}

export function ApproverDeclarationRecord({ decl, pdfUrl }: Props) {
  const url = usableUrl(pdfUrl);
  return (
    <div data-testid="approver-declaration-record" className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h2 className="text-sm font-semibold text-gray-800 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[var(--brand-primary)]" /> Sub-Stockist approver declaration
        </h2>
        {decl.signed ? (
          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 flex items-center gap-1">
            <CheckCircle className="w-3 h-3" /> Signed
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
            <div className="flex gap-2"><dt className="text-gray-500 w-20 shrink-0">Signed by</dt><dd className="text-gray-800 font-medium" data-testid="approver-decl-signer">{decl.approverName ?? '—'}</dd></div>
            <div className="flex gap-2"><dt className="text-gray-500 w-20 shrink-0">Role</dt><dd className="text-gray-800">{decl.approverLevelName ?? '—'}</dd></div>
            <div className="flex gap-2"><dt className="text-gray-500 w-20 shrink-0">Signed at</dt><dd className="text-gray-800">{fmtIst(decl.signedAt) ?? '—'}</dd></div>
            <div className="flex gap-2">
              <dt className="text-gray-500 w-20 shrink-0">OTP</dt>
              <dd data-testid="approver-decl-otp-verified" className={decl.otpVerifiedAt ? 'text-emerald-700 font-medium' : 'text-gray-500'}>
                {decl.otpVerifiedAt ? `OTP verified · ${fmtIst(decl.otpVerifiedAt)}` : 'OTP verification not recorded'}
              </dd>
            </div>
          </dl>

          <div className="flex items-center gap-2 flex-wrap">
            {url ? (
              <>
                <a href={url} target="_blank" rel="noopener noreferrer" data-testid="approver-decl-pdf-view"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50">
                  <ExternalLink className="w-3.5 h-3.5" /> View signed PDF
                </a>
                <a href={url} download="asm-declaration.pdf" data-testid="approver-decl-pdf-download"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50">
                  <Download className="w-3.5 h-3.5" /> Download
                </a>
              </>
            ) : (
              <p data-testid="approver-decl-pdf-missing" className="text-xs text-amber-700">
                The signed PDF couldn&apos;t be loaded right now — reload the page to try again.
              </p>
            )}
          </div>

          {decl.text && (
            <details className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
              <summary className="text-xs text-gray-600 cursor-pointer">Declaration text (as signed)</summary>
              <p data-testid="approver-decl-admin-text" className="mt-2 text-xs text-gray-800 whitespace-pre-wrap">{decl.text}</p>
            </details>
          )}
          {decl.signatureViewUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={decl.signatureViewUrl} alt="Approver signature" className="h-16 object-contain bg-white border border-gray-100 rounded" />
          )}
        </>
      ) : (
        <p className="text-xs text-gray-600">
          The ASM-level manager signs this declaration (with an OTP) when they approve. It must be signed before Gifsy can approve this KYC.
        </p>
      )}
    </div>
  );
}
