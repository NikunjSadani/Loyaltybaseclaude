'use client';

/* ─── AsmDeclarationView ─────────────────────────────────────────────────────────────
   On-screen WYSIWYG of the Bajaj Sub-D "DECLARATION BY AREA SALES MANAGER (ASM)" — the exact server-rendered
   document that is hashed and printed to the PDF. Same deed look as the SO Declaration (serif body, filled-in
   values highlighted green/bold, signature block). Rendered to the approver (before signing) and, once signed,
   to everyone who can open the KYC.
─────────────────────────────────────────────────────────────────────────────── */

import type { AsmDeclarationDocument, DeclSeg } from '@/lib/asm-declaration';

function Runs({ segs }: { segs: DeclSeg[] }) {
  return (
    <>
      {segs.map((s, j) =>
        s.v ? (
          <span
            key={j}
            data-decl-value=""
            className="rounded px-1 font-semibold"
            style={{ background: '#dcfce7', color: '#14532d', fontFamily: 'ui-sans-serif, system-ui, sans-serif', fontSize: '12px' }}
          >
            {s.t}
          </span>
        ) : (
          <span key={j}>{s.t}</span>
        ),
      )}
    </>
  );
}

export function AsmDeclarationView({
  doc,
  signatureUrl = null,
  signed = false,
  className = '',
}: {
  doc: AsmDeclarationDocument;
  /** The approver's drawn signature (data / signed URL) once signed, or the live pad preview. */
  signatureUrl?: string | null;
  signed?: boolean;
  className?: string;
}) {
  return (
    <div
      data-testid="asm-declaration-view"
      className={`rounded-xl border border-gray-200 bg-white p-4 text-[12.5px] leading-relaxed text-gray-900 ${className}`}
      style={{ fontFamily: 'Georgia, "Times New Roman", serif' }}
    >
      <div className="text-center mb-3">
        <p className="font-bold text-[13.5px]">{doc.title}</p>
        <p className="text-[12px] text-gray-700">{doc.subtitle}</p>
      </div>
      <div className="text-[11.5px] text-gray-600 mb-3">
        {doc.addressee.map((l) => (
          <span key={l} className="block">{l}</span>
        ))}
      </div>
      <p className="mb-2.5"><Runs segs={doc.subject} /></p>
      <p className="mb-1.5"><Runs segs={doc.intro} /></p>
      <ol className="list-decimal pl-5 space-y-1.5 mb-3">
        {doc.points.map((p, i) => (
          <li key={i}><Runs segs={p} /></li>
        ))}
      </ol>
      <div className="mt-3" style={{ fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}>
        <p className="text-[11.5px] font-semibold text-gray-700">Approved by:</p>
        <div className="h-12 flex items-end my-1">
          {signatureUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={signatureUrl} alt={`${doc.approvedBy.name || 'Approver'} signature`} className="max-h-12 object-contain" />
          ) : (
            <span className="text-amber-600 text-[11px]">{signed ? 'signature on the PDF' : 'awaiting signature'}</span>
          )}
        </div>
        <p className="text-[12px]">(<Runs segs={[{ t: doc.approvedBy.designation, v: true }]} />)</p>
        <p className="text-[12px]">Name: <Runs segs={[{ t: doc.approvedBy.name, v: true }]} /></p>
        <p className="text-[12px]">Date: <Runs segs={[{ t: doc.approvedBy.date, v: true }]} /></p>
        <p className="text-[12px]">
          Place: {doc.approvedBy.place ? <Runs segs={[{ t: doc.approvedBy.place, v: true }]} /> : <span className="text-red-700">— required —</span>}
        </p>
      </div>
    </div>
  );
}
