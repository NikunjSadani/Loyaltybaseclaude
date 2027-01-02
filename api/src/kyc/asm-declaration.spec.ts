/**
 * Bajaj Sub-D ASM declaration — the pure wording / rules (asm-declaration.ts), the server PDF (asm-declaration-pdf.ts)
 * and the offline Place lookup (approver-place.ts). Contract: platform/docs/plans/SUBSTOCKIST-KYC.md §5.
 */
import { inflateSync } from 'zlib';
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import {
  approverDesignationFor,
  asmDeclarationApplies,
  asmDeclarationHash,
  asmDeclarationMissing,
  asmDeclarationPlainText,
  asmDeclarationUnprintable,
  buildAsmDeclarationDocument,
  cleanDeclValue,
  isWinAnsiPrintable,
  composeDeclAddress,
  ddmmyyyyIst,
  normalizeTypedPlace,
  type AsmDeclarationFields,
} from './asm-declaration';
import { buildAsmDeclarationPdf, signatureImageKind } from './asm-declaration-pdf';
import { pickPlaceCity, resolvePlaceCity, tidyCity } from './approver-place';

const FIELDS: AsmDeclarationFields = {
  outletName: 'Shree Traders',
  outletCode: 'SD-1001',
  distributorName: 'Metro Distributors',
  distributorCode: 'DB-42',
  outletAddress: '12 MG Road, Pune, Maharashtra, 411001',
  approverName: 'Ravi Kumar',
  approverDesignation: 'Area Sales Manager',
  approverEmployeeCode: 'EMP0042',
  kycDate: '20-12-2026',
  submitterName: 'Ishaan',
  submitterDesignation: 'ISR',
  approvalDate: '02-01-2027',
  place: 'Pune',
};

const SIG_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

describe('asm-declaration (pure)', () => {
  it('gate: Bajaj + SUBSTOCKIST only', () => {
    expect(asmDeclarationApplies('bajaj', 'SUBSTOCKIST')).toBe(true);
    expect(asmDeclarationApplies('bajaj', 'STANDARD')).toBe(false);
    expect(asmDeclarationApplies('deoleo', 'SUBSTOCKIST')).toBe(false);
    expect(asmDeclarationApplies(null, 'SUBSTOCKIST')).toBe(false);
  });

  it('designation: an ASM prints "Area Sales Manager"; anyone else prints their own level name', () => {
    expect(approverDesignationFor('ASM', 'Area Sales Mgr (Bajaj)')).toBe('Area Sales Manager');
    expect(approverDesignationFor('RSM', 'Regional Sales Manager')).toBe('Regional Sales Manager');
    expect(approverDesignationFor('SO', '')).toBe('SO');
  });

  it('dates are IST DD-MM-YYYY (an evening UTC time rolls to the next IST day)', () => {
    expect(ddmmyyyyIst(new Date('2026-12-31T19:00:00Z'))).toBe('01-01-2027');
    expect(ddmmyyyyIst(new Date('2027-01-02T05:00:00Z'))).toBe('02-01-2027');
  });

  it('address: street + line 2 + city + state + pincode; a missing street/city/state/pincode → "" (missing)', () => {
    expect(composeDeclAddress({ addressLine1: '1 A St', addressLine2: ' ', city: 'Pune', state: 'MH', pincode: '411001' })).toBe(
      '1 A St, Pune, MH, 411001',
    );
    expect(composeDeclAddress({ addressLine1: '1 A St', city: 'Pune', state: 'MH', pincode: null })).toBe('');
  });

  it('the exact owner text, numbered points, approved-by block; hash is stable and changes with any blank', () => {
    const text = asmDeclarationPlainText(buildAsmDeclarationDocument(FIELDS));
    expect(text.split('\n').slice(0, 9)).toEqual([
      'DECLARATION BY AREA SALES MANAGER (ASM)',
      '(Confirmation of Genuineness of Sub-D and KYC)',
      '',
      'To,',
      'Bajaj Consumer Care Limited (BCCL)',
      '1231, Solitaire Corporate Park,',
      '151, M. Vasanji Marg, Opp. Apple Heritage,',
      'Chakala, Andheri East, Mumbai- 400 093',
      '',
    ]);
    expect(text).toContain('Subject: Confirmation of Genuineness and KYC of Sub-D M/s Shree Traders (Sub-D DMS Code SD-1001)');
    expect(text).toContain('I, Ravi Kumar, Area Sales Manager, Bajaj Consumer Care Limited HQ. EMP0042), hereby declare and certify that:');
    expect(text).toContain('4. Based on the above, I confirm that the above Sub-D is genuine and not fictitious, and I approve its KYC.');
    expect(text).toContain('5. This declaration may be treated as proof of evidence for all future purposes and audit-related queries.');
    expect(text.endsWith('Approved by:\n(Area Sales Manager)\nName: Ravi Kumar\nSignature: [drawn signature]\nDate: 02-01-2027\nPlace: Pune')).toBe(true);
    const h = asmDeclarationHash(text);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(asmDeclarationHash(asmDeclarationPlainText(buildAsmDeclarationDocument(FIELDS)))).toBe(h);
    expect(asmDeclarationHash(asmDeclarationPlainText(buildAsmDeclarationDocument({ ...FIELDS, place: 'Mumbai' })))).not.toBe(h);
  });

  it('missing blanks are listed in order with who can fix them; blank values print as a visible line', () => {
    const f = { ...FIELDS, distributorCode: '', approverEmployeeCode: ' ', outletAddress: '' };
    expect(asmDeclarationMissing(f).map((m) => m.field)).toEqual(['distributorCode', 'outletAddress', 'approverEmployeeCode']);
    expect(asmDeclarationMissing(FIELDS)).toEqual([]);
    expect(asmDeclarationPlainText(buildAsmDeclarationDocument(f))).toContain('Distributor Code __________');
  });

  it('printability (WinAnsi): Latin + its punctuation pass; Devanagari / emoji are named as unprintable', () => {
    expect(isWinAnsiPrintable('Shree Traders – Pune, “Main” Rd. café')).toBe(true);
    expect(isWinAnsiPrintable('श्री')).toBe(false);
    expect(isWinAnsiPrintable('Shop 😀')).toBe(false);
    expect(asmDeclarationUnprintable({ ...FIELDS, outletName: 'श्री ट्रेडर्स', place: 'पुणे' }).map((m) => m.field)).toEqual([
      'outletName',
      'place',
    ]);
    expect(asmDeclarationUnprintable(FIELDS)).toEqual([]);
  });

  it('cleanDeclValue: zero-width / soft hyphen removed, line breaks + repeated spaces collapsed, trimmed', () => {
    expect(cleanDeclValue('  Shree\u200B Traders\r\n\tPune\uFEFF ')).toBe('Shree Traders Pune');
    expect(cleanDeclValue(null)).toBe('');
    expect(isWinAnsiPrintable(cleanDeclValue('Main\u200D Road'))).toBe(true);
  });

  it('the address fix names the Gifsy re-KYC flag (a field-flagged re-KYC pins the stored address)', () => {
    const [m] = asmDeclarationMissing({ ...FIELDS, outletAddress: '' });
    expect(m.fixBy).toContain('or ask Gifsy to flag the address for re-KYC');
  });

  it('typed place: trimmed, collapsed, 2–80 chars', () => {
    expect(normalizeTypedPlace('  Navi   Mumbai ')).toBe('Navi Mumbai');
    expect(normalizeTypedPlace('x')).toBeNull();
    expect(normalizeTypedPlace('y'.repeat(81))).toBeNull();
    expect(normalizeTypedPlace(42)).toBeNull();
  });
});

describe('approver-place (offline city from the outlet master)', () => {
  const PUNE = { lat: 18.5204, lng: 73.8567 };
  it('consensus of the nearest geo-tagged outlets within 25 km; tie → the nearer city', () => {
    expect(
      pickPlaceCity(PUNE, [
        { lat: 18.521, lng: 73.857, city: 'PUNE' },
        { lat: 18.53, lng: 73.86, city: 'pune ' },
        { lat: 18.6, lng: 73.8, city: 'Pimpri Chinchwad' },
      ]),
    ).toBe('Pune');
    expect(pickPlaceCity(PUNE, [{ lat: 18.6, lng: 73.8, city: 'Pimpri' }, { lat: 18.55, lng: 73.86, city: 'Pune' }])).toBe('Pune');
  });
  it('nothing in range / no city / 0,0 sentinel → null (the approver types it)', () => {
    expect(pickPlaceCity(PUNE, [{ lat: 19.076, lng: 72.8777, city: 'Mumbai' }])).toBeNull();
    expect(pickPlaceCity(PUNE, [{ lat: 18.521, lng: 73.857, city: '' }, { lat: 0, lng: 0, city: 'X' }])).toBeNull();
  });
  it('tidyCity title-cases', () => {
    expect(tidyCity('NAVI  MUMBAI')).toBe('Navi Mumbai');
  });
  it('resolvePlaceCity: growing tenant-scoped boxes, stable order; stops once enough voters; unusable fix never queries', async () => {
    const findMany = jest.fn().mockResolvedValue([{ latitude: '18.521', longitude: '73.857', city: 'Pune' }]);
    const db = { outlet: { findMany } } as never;
    await expect(resolvePlaceCity(db, 'bajaj', PUNE.lat, PUNE.lng)).resolves.toBe('Pune');
    expect(findMany).toHaveBeenCalledTimes(3); // 1 row < 15 voters → every box tried
    const [first, , last] = findMany.mock.calls.map((c) => c[0]);
    expect(first.where).toMatchObject({ clientId: 'bajaj', deletedAt: null });
    expect(first.orderBy).toEqual([{ id: 'asc' }]);
    expect(first.where.latitude.gte).toBeCloseTo(18.5004);
    expect(last.where.latitude.gte).toBeCloseTo(18.2704);
    // A dense first box (≥ 15 outlets) is enough — one query.
    findMany.mockClear();
    findMany.mockResolvedValue(Array.from({ length: 20 }, () => ({ latitude: '18.521', longitude: '73.857', city: 'Pune' })));
    await expect(resolvePlaceCity(db, 'bajaj', PUNE.lat, PUNE.lng)).resolves.toBe('Pune');
    expect(findMany).toHaveBeenCalledTimes(1);
    findMany.mockClear();
    await expect(resolvePlaceCity(db, 'bajaj', 0, 0)).resolves.toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('asm-declaration-pdf (server-built)', () => {
  /** Every shown text run (pdf-lib draws `<hex> Tj`) + embedded images, parsed back from the bytes. */
  const parsePdf = async (bytes: Uint8Array) => {
    const doc = await PDFDocument.load(bytes);
    let text = '';
    const images: Array<{ w: number; h: number }> = [];
    let greenFill = false;
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const d = obj.dict;
      if (d.get(PDFName.of('Subtype')) === PDFName.of('Image')) {
        images.push({ w: (d.get(PDFName.of('Width')) as PDFNumber).asNumber(), h: (d.get(PDFName.of('Height')) as PDFNumber).asNumber() });
        continue;
      }
      let content: Buffer;
      try {
        content = d.get(PDFName.of('Filter')) === PDFName.of('FlateDecode') ? inflateSync(Buffer.from(obj.contents)) : Buffer.from(obj.contents);
      } catch {
        continue;
      }
      const s = content.toString('latin1');
      if (/0\.86\d* 0\.98\d* 0\.9\d* rg/.test(s)) greenFill = true;
      for (const m of s.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) text += Buffer.from(m[1], 'hex').toString('latin1') + ' ';
    }
    return { text: text.replace(/\s+/g, ' '), images, pages: doc.getPageCount(), greenFill };
  };

  it('signature kind by magic bytes', () => {
    expect(signatureImageKind(SIG_PNG)).toBe('png');
    expect(signatureImageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpg');
    expect(signatureImageKind(Buffer.from('%PDF'))).toBeNull();
  });

  it('prints the document word for word, highlights filled values, embeds the signature, prints the fingerprint', async () => {
    const document = buildAsmDeclarationDocument(FIELDS);
    const text = asmDeclarationPlainText(document);
    const hash = asmDeclarationHash(text);
    const bytes = await buildAsmDeclarationPdf({
      document, textHash: hash, signature: { bytes: SIG_PNG, kind: 'png' },
      audit: { signedAtIst: '02-01-2027 11:05', otpPhoneMasked: '******3210', placeSource: 'GPS' },
    });
    expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe('%PDF-');
    const p = await parsePdf(bytes);
    const flat = p.text;
    expect(flat).toContain('DECLARATION BY AREA SALES MANAGER (ASM)');
    // Each word is its own text run, so runs read back space-separated.
    expect(flat).toContain('Subject: Confirmation of Genuineness and KYC of Sub-D M/s Shree Traders (Sub-D DMS Code SD-1001');
    expect(flat).toContain('Distributor Code DB-42');
    expect(flat).toContain('Name: Ravi Kumar');
    expect(flat).toContain('Place: Pune');
    expect(flat).toContain(hash);
    expect(flat).toContain("OTP verified on the approver's registered mobile ******3210");
    expect(p.images.some((i) => i.w === 1 && i.h === 1)).toBe(true);
    expect(p.greenFill).toBe(true);
  });

  it('a long unbroken word is split across lines (nothing runs off the page); every character survives', async () => {
    const token = 'X'.repeat(300);
    const document = buildAsmDeclarationDocument({ ...FIELDS, outletAddress: `Plot ${token}, Pune` });
    const bytes = await buildAsmDeclarationPdf({
      document, textHash: 'h', signature: { bytes: SIG_PNG, kind: 'png' },
      audit: { signedAtIst: '02-01-2027 11:05', otpPhoneMasked: null, placeSource: 'TYPED_OVERRIDE', gpsCity: 'Pune', signatureSha256: 'b'.repeat(64) },
    });
    const doc = await PDFDocument.load(bytes);
    const runs: string[] = [];
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      let content: Buffer;
      try {
        content = obj.dict.get(PDFName.of('Filter')) === PDFName.of('FlateDecode') ? inflateSync(Buffer.from(obj.contents)) : Buffer.from(obj.contents);
      } catch {
        continue;
      }
      for (const m of content.toString('latin1').matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) runs.push(Buffer.from(m[1], 'hex').toString('latin1'));
    }
    const xRuns = runs.filter((r) => /^X+,?$/.test(r));
    expect(xRuns.length).toBeGreaterThan(1); // split
    expect(xRuns.join('').replace(',', '')).toBe(token); // nothing lost
    // Bold 10.5pt "X" ≈ 7pt wide; the text block is 483pt → no piece may exceed ~70 characters.
    expect(Math.max(...xRuns.map((r) => r.length))).toBeLessThanOrEqual(72);
    expect(runs.join(' ')).toContain('GPS suggested');
    expect(runs.join(' ')).toContain('b'.repeat(64));
  });
});
