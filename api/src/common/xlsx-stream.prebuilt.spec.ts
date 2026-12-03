// writeWorkbook: a prebuilt workbook written as the WHOLE file (Bajaj client-format payout report, owner 2026-12-02).
import { PassThrough } from 'node:stream';
import { createXlsxStreamWriter } from './xlsx-stream';
import { abortableWriter } from '../exports/exports-processor.service';

async function collect(run: (w: ReturnType<typeof createXlsxStreamWriter>) => Promise<void>): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((r) => sink.on('end', () => r()));
  const w = createXlsxStreamWriter(sink);
  await run(w);
  await w.finish(); // a no-op after writeWorkbook
  await done;
  return Buffer.concat(chunks);
}

describe('XlsxStreamWriter.writeWorkbook', () => {
  it('writes exactly the given bytes as the file, counts its rows, and finish() adds nothing', async () => {
    const bytes = Buffer.from('PK-prebuilt-workbook-bytes');
    let rows = 0;
    const out = await collect(async (w) => {
      await w.writeWorkbook!(bytes, 7);
      rows = w.rowCount;
    });
    expect(out.equals(bytes)).toBe(true);
    expect(rows).toBe(7);
  });

  it('refuses when a sheet was already started (never two workbooks in one file)', async () => {
    const sink = new PassThrough();
    sink.resume();
    const w = createXlsxStreamWriter(sink);
    await w.addSheet('S', ['a']);
    await expect(w.writeWorkbook!(Buffer.from('x'), 1)).rejects.toThrow(/only content/);
    await w.finish();
  });

  it('rejects when the destination fails while the bytes are written (never resolves a file that did not land)', async () => {
    const { Writable } = await import('node:stream');
    const failing = new Writable({
      write(_chunk, _enc, cb) {
        cb(new Error('upload rejected'));
      },
    });
    failing.on('error', () => undefined);
    const w = createXlsxStreamWriter(failing);
    await expect(w.writeWorkbook!(Buffer.from('bytes'), 1)).rejects.toThrow('upload rejected');
  });

  it('the worker/instant abortable wrapper passes it through and still honours an abort', async () => {
    const sink = new PassThrough();
    sink.resume();
    let aborted: Error | null = null;
    const w = abortableWriter(createXlsxStreamWriter(sink), () => aborted);
    aborted = new Error('superseded');
    await expect(w.writeWorkbook!(Buffer.from('x'), 1)).rejects.toThrow('superseded');
  });
});
