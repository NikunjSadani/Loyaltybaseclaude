/**
 * asm-declaration-pdf.ts — the SERVER-built Bajaj Sub-D ASM declaration PDF (revived from the 2026-12-23 build, updated
 * to the owner's 2027-01-02 document; platform/docs/plans/SUBSTOCKIST-KYC.md §5.6). Rendered with pdf-lib ONLY from the
 * server's own snapshot (asm-declaration.ts document) + the signature image the approver drew — the client never
 * supplies the PDF. Filled-in values are printed BOLD on a light-green highlight (the on-screen look of the SO
 * Declaration). Pure (no Prisma / storage I/O).
 *
 * Font: pdf-lib's standard Helvetica (WinAnsi). A character it cannot encode (e.g. Devanagari) is replaced with '?'
 * rather than failing the approval — the authoritative text is the snapshot JSON (`approverDeclaration.text`).
 */
import { PDFDocument, PDFFont, PDFImage, PDFPage, StandardFonts, rgb } from 'pdf-lib';
import type { AsmDeclarationDocument, DeclSeg } from './asm-declaration';

export interface AsmDeclarationPdfInput {
  document: AsmDeclarationDocument;
  textHash: string;
  signature: { bytes: Uint8Array; kind: 'png' | 'jpg' };
  /** Audit footer (outside the declaration text): IST sign time, masked OTP phone, how the place was taken. */
  /** placeSource: GPS city / typed because no location / typed because no city was found from the GPS fix. */
  audit: {
    signedAtIst: string;
    otpPhoneMasked: string | null;
    /** GPS city / typed (no location) / typed (no city found from GPS) / typed correction of the GPS city. */
    placeSource: 'GPS' | 'TYPED' | 'TYPED_NO_CITY' | 'TYPED_OVERRIDE';
    /** The city the GPS fix suggested (printed with a typed correction). */
    gpsCity?: string | null;
    /** SHA-256 hex of the signature image bytes embedded above. */
    signatureSha256?: string;
  };
}

/** 'png' | 'jpg' from the magic bytes, else null (only these two can be embedded). */
export function signatureImageKind(bytes: Uint8Array | null | undefined): 'png' | 'jpg' | null {
  if (!bytes || bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  return null;
}

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 56;
const INK = rgb(0.07, 0.07, 0.07);
const GREEN_TEXT = rgb(0.078, 0.325, 0.176); // #14532d
const GREEN_BG = rgb(0.863, 0.988, 0.906); // #dcfce7
const GREY = rgb(0.42, 0.45, 0.5);

/** Replace every character the font cannot encode with '?', so drawing never throws. */
function encodable(font: PDFFont, s: string): string {
  let out = '';
  for (const ch of s.replace(/\t/g, '    ').replace(/[\r\n]+/g, ' ')) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += '?';
    }
  }
  return out;
}

interface Word {
  text: string;
  v: boolean;
  /** A space precedes this word on the same line. */
  spaceBefore: boolean;
}

/** Split runs into words that remember whether they are a filled value and whether a space preceded them. */
function toWords(segs: DeclSeg[]): Word[] {
  const words: Word[] = [];
  let pendingSpace = false;
  for (const seg of segs) {
    const parts = seg.t.split(/(\s+)/);
    for (const p of parts) {
      if (p === '') continue;
      if (/^\s+$/.test(p)) {
        pendingSpace = true;
        continue;
      }
      words.push({ text: p, v: !!seg.v, spaceBefore: pendingSpace });
      pendingSpace = false;
    }
  }
  return words;
}

export async function buildAsmDeclarationPdf(input: AsmDeclarationPdfInput): Promise<Uint8Array> {
  const d = input.document;
  const doc = await PDFDocument.create();
  doc.setTitle(`${d.title} ${d.subtitle}`);
  doc.setProducer('Gifsy Loyaltybase');
  doc.setCreator('Gifsy Loyaltybase');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const width = A4[0] - MARGIN * 2;

  let page: PDFPage = doc.addPage(A4);
  let y = A4[1] - MARGIN;
  const newPageIfNeeded = (h: number) => {
    if (y - h < MARGIN) {
      page = doc.addPage(A4);
      y = A4[1] - MARGIN;
    }
  };

  /** A plain line (optionally centred / bold / grey). */
  const line = (s: string, o: { size?: number; f?: PDFFont; center?: boolean; color?: ReturnType<typeof rgb>; gap?: number } = {}) => {
    const size = o.size ?? 10.5;
    const f = o.f ?? font;
    const txt = encodable(f, s);
    newPageIfNeeded(size + 5);
    const w = f.widthOfTextAtSize(txt, size);
    page.drawText(txt, { x: o.center ? (A4[0] - w) / 2 : MARGIN, y: y - size, size, font: f, color: o.color ?? INK });
    y -= size + 5 + (o.gap ?? 0);
  };

  /** A wrapped paragraph of runs; filled values are bold green on a green highlight. `indent` for numbered points. */
  const para = (
    segs: DeclSeg[],
    o: { size?: number; gap?: number; label?: string; indent?: number; color?: ReturnType<typeof rgb> } = {},
  ) => {
    const size = o.size ?? 10.5;
    const lh = size + 5.5;
    const indent = o.indent ?? 0;
    const x0 = MARGIN + indent;
    const maxW = width - indent;
    // A single word wider than the line (e.g. a long unbroken address token) is hard-split into line-wide pieces, so
    // no text ever runs off the page edge (the pieces after the first carry no leading space).
    const words: Word[] = [];
    for (const w0 of toWords(segs)) {
      const f = w0.v ? bold : font;
      const w = { ...w0, text: encodable(f, w0.text) };
      if (f.widthOfTextAtSize(w.text, size) <= maxW) {
        words.push(w);
        continue;
      }
      let rest = w.text;
      let first = true;
      while (rest.length > 0) {
        let cut = rest.length;
        while (cut > 1 && f.widthOfTextAtSize(rest.slice(0, cut), size) > maxW) cut--;
        words.push({ text: rest.slice(0, cut), v: w.v, spaceBefore: first ? w.spaceBefore : false });
        rest = rest.slice(cut);
        first = false;
      }
    }
    const lines: Word[][] = [];
    let cur: Word[] = [];
    let curW = 0;
    const space = font.widthOfTextAtSize(' ', size);
    for (const w of words) {
      const f = w.v ? bold : font;
      const ww = f.widthOfTextAtSize(w.text, size);
      const add = (cur.length && w.spaceBefore ? space : 0) + ww;
      if (cur.length && curW + add > maxW) {
        lines.push(cur);
        cur = [{ ...w, spaceBefore: false }];
        curW = ww;
      } else {
        cur.push(cur.length ? w : { ...w, spaceBefore: false });
        curW += cur.length === 1 ? ww : add;
      }
    }
    if (cur.length) lines.push(cur);
    lines.forEach((ln, i) => {
      newPageIfNeeded(lh);
      if (i === 0 && o.label) {
        page.drawText(o.label, { x: MARGIN, y: y - size, size, font, color: INK });
      }
      let x = x0;
      for (const w of ln) {
        if (w.spaceBefore) x += space;
        const f = w.v ? bold : font;
        const ww = f.widthOfTextAtSize(w.text, size);
        if (w.v) {
          page.drawRectangle({ x: x - 1, y: y - size - 2.5, width: ww + 2, height: size + 4, color: GREEN_BG });
        }
        page.drawText(w.text, { x, y: y - size, size, font: f, color: w.v ? GREEN_TEXT : (o.color ?? INK) });
        x += ww;
      }
      y -= lh;
    });
    y -= o.gap ?? 0;
  };

  line(d.title, { size: 13.5, f: bold, center: true, gap: 1 });
  line(d.subtitle, { size: 11, center: true, gap: 14 });
  for (const a of d.addressee) line(a, { size: 10.5 });
  y -= 10;
  para(d.subject, { gap: 10 });
  para(d.intro, { gap: 6 });
  d.points.forEach((p, i) => para(p, { label: `${i + 1}.`, indent: 18, gap: 6 }));
  y -= 10;

  // Approved by — the drawn signature, scaled to fit a 200 x 70 box.
  const img: PDFImage =
    input.signature.kind === 'png' ? await doc.embedPng(input.signature.bytes) : await doc.embedJpg(input.signature.bytes);
  const scale = Math.min(200 / img.width, 70 / img.height, 1);
  const w = img.width * scale;
  const h = img.height * scale;
  newPageIfNeeded(h + 130);
  line('Approved by:', { f: bold, gap: 2 });
  page.drawImage(img, { x: MARGIN, y: y - h, width: w, height: h });
  y -= h + 4;
  para([{ t: '(' }, { t: d.approvedBy.designation, v: true }, { t: ')' }]);
  para([{ t: 'Name: ' }, { t: d.approvedBy.name, v: true }]);
  line('Signature: (drawn above)');
  para([{ t: 'Date: ' }, { t: d.approvedBy.date, v: true }]);
  para([{ t: 'Place: ' }, { t: d.approvedBy.place, v: true }], { gap: 16 });

  // Audit footer — outside the declaration text.
  const a = input.audit;
  // Wrapped (para), so a long footer never runs off the page.
  para(
    [{
      t: `Signed ${a.signedAtIst} IST · OTP verified on the approver's registered mobile ${a.otpPhoneMasked ?? '—'} · Place ${
        a.placeSource === 'GPS'
          ? 'from GPS'
          : a.placeSource === 'TYPED_OVERRIDE'
            ? `typed by the approver (GPS suggested ${a.gpsCity ?? '—'})`
            : a.placeSource === 'TYPED_NO_CITY'
              ? 'typed by the approver (no city found from GPS)'
              : 'typed by the approver (location unavailable)'
      }`,
    }],
    { size: 7.5, color: GREY },
  );
  line(`Declaration text SHA-256: ${input.textHash}`, { size: 7.5, color: GREY });
  if (a.signatureSha256) line(`Signature image SHA-256: ${a.signatureSha256}`, { size: 7.5, color: GREY });
  line('Generated by the Gifsy Loyaltybase server from the signed record.', { size: 7.5, color: GREY });

  return doc.save({ useObjectStreams: false });
}
