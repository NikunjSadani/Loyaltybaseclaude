/**
 * asm-declaration-pdf.ts — the SERVER-built Sub-Stockist ASM-level declaration PDF (owner decision 2026-12-23;
 * platform/docs/plans/SUBSTOCKIST-KYC.md §7). Rendered with pdf-lib ONLY from the server's own immutable snapshot +
 * the signature image the approver uploaded — the client never supplies the PDF. Pure (no Prisma / storage I/O).
 *
 * Font: pdf-lib's standard Helvetica (WinAnsi). A character it cannot encode (e.g. Devanagari, ₹) is replaced with
 * '?' rather than failing the approval — the authoritative text is the snapshot JSON (`approverDeclaration.text`).
 */
import { PDFDocument, PDFFont, PDFImage, PDFPage, StandardFonts, rgb } from 'pdf-lib';

export interface AsmDeclarationPdfInput {
  text: string;
  textHash: string;
  approverName: string | null;
  approverLevelName: string | null;
  approverEmployeeCode: string | null;
  signedAtIst: string; // dd-MMM-yyyy HH:mm IST
  otpPhoneMasked: string | null;
  otpVerifiedAtIst: string;
  outlet: { name: string; code: string; address: string; ownerName: string; pan: string; gstin: string };
  signature: { bytes: Uint8Array; kind: 'png' | 'jpg' };
  title?: string;
}

/** 'png' | 'jpg' from the magic bytes, else null (only these two can be embedded). */
export function signatureImageKind(bytes: Uint8Array | null | undefined): 'png' | 'jpg' | null {
  if (!bytes || bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  return null;
}

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 50;

/** Replace every character the font cannot encode with '?', so drawing never throws. */
function encodable(font: PDFFont, s: string): string {
  let out = '';
  for (const ch of s.replace(/\t/g, '    ')) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += '?';
    }
  }
  return out;
}

/** Greedy word wrap to `width` (a single over-long word is hard-broken). */
function wrap(font: PDFFont, size: number, text: string, width: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/(\s+)/).filter((w) => w !== '');
    let line = '';
    for (const w of words) {
      const candidate = line + w;
      if (font.widthOfTextAtSize(candidate, size) <= width) {
        line = candidate;
        continue;
      }
      if (line.trim() !== '') lines.push(line.trimEnd());
      let rest = w.trimStart();
      while (font.widthOfTextAtSize(rest, size) > width && rest.length > 1) {
        let cut = rest.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > width) cut--;
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

export async function buildAsmDeclarationPdf(input: AsmDeclarationPdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(input.title ?? 'Sub-Stockist KYC — ASM declaration');
  doc.setProducer('Gifsy Loyaltybase');
  doc.setCreator('Gifsy Loyaltybase');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const width = A4[0] - MARGIN * 2;

  let page: PDFPage = doc.addPage(A4);
  let y = A4[1] - MARGIN;
  const ensure = (h: number) => {
    if (y - h < MARGIN) {
      page = doc.addPage(A4);
      y = A4[1] - MARGIN;
    }
  };
  const draw = (s: string, opts: { size?: number; f?: PDFFont; gap?: number } = {}) => {
    const size = opts.size ?? 10;
    const f = opts.f ?? font;
    for (const line of wrap(f, size, encodable(f, s), width)) {
      ensure(size + 4);
      page.drawText(line, { x: MARGIN, y: y - size, size, font: f, color: rgb(0, 0, 0) });
      y -= size + 4;
    }
    y -= opts.gap ?? 0;
  };

  draw(input.title ?? 'Sub-Stockist KYC — ASM declaration', { size: 15, f: bold, gap: 8 });
  draw(`Outlet: ${input.outlet.name} (${input.outlet.code})`);
  draw(`Address: ${input.outlet.address}`);
  draw(`Owner: ${input.outlet.ownerName}    PAN: ${input.outlet.pan}    GSTIN: ${input.outlet.gstin}`, { gap: 10 });

  draw('Declaration', { size: 12, f: bold, gap: 2 });
  draw(input.text, { size: 10.5, gap: 14 });

  // Signature image, scaled to fit a 220 x 90 box.
  const img: PDFImage =
    input.signature.kind === 'png' ? await doc.embedPng(input.signature.bytes) : await doc.embedJpg(input.signature.bytes);
  const scale = Math.min(220 / img.width, 90 / img.height, 1);
  const w = img.width * scale;
  const h = img.height * scale;
  ensure(h + 70);
  draw('Signature of the approver:', { f: bold, gap: 2 });
  page.drawImage(img, { x: MARGIN, y: y - h, width: w, height: h });
  y -= h + 8;
  draw(`Name: ${input.approverName ?? '—'}`);
  draw(`Role: ${input.approverLevelName ?? '—'}    Employee code: ${input.approverEmployeeCode ?? '—'}`);
  draw(`Signed: ${input.signedAtIst} IST`);
  draw(
    `OTP verified on the approver's registered mobile ${input.otpPhoneMasked ?? '—'} at ${input.otpVerifiedAtIst} IST`,
    { gap: 10 },
  );
  draw(`Declaration text SHA-256: ${input.textHash}`, { size: 7.5 });
  draw('Generated by the Gifsy Loyaltybase server from the signed record.', { size: 7.5 });

  return doc.save({ useObjectStreams: false });
}
