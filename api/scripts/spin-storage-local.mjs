#!/usr/bin/env node
/**
 * LOCAL ONLY: a small stand-in for Google file storage, covering the calls the wheel makes through StorageService:
 * save, read, metadata (also the "does it exist" check), copy and delete, plus the partial read that client logos need.
 * Anything else answers 501 and is logged.
 *
 * The @google-cloud/storage package sends every call here, without a Google login, while STORAGE_EMULATOR_HOST is set.
 * Nothing is passed on to Google. If this is stopped, saves fail.
 *
 *   node api/scripts/spin-storage-local.mjs
 *
 * Reads STORAGE_EMULATOR_HOST (address to listen on) and GCS_BUCKET (the only bucket served) from api/.env.
 * Files go to api/spin-local-files.tmp, which git ignores. See platform/docs/plans/SPIN-LOCAL-RUNBOOK.md.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = path.join(API, 'spin-local-files.tmp');
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

const env = parseEnv(fs.readFileSync(path.join(API, '.env'), 'utf8'));
const address = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(env.STORAGE_EMULATOR_HOST ?? '');
const BUCKET = env.GCS_BUCKET ?? '';
if (!address || !/^LOCAL-/.test(BUCKET)) {
  console.error('spin-storage-local: api/.env needs STORAGE_EMULATOR_HOST=http://127.0.0.1:<port> and a GCS_BUCKET starting with LOCAL-');
  process.exit(1);
}
const PORT = Number(address[1]);
fs.mkdirSync(FILES, { recursive: true });

// CRC-32C: the package compares it after every save and read.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c;
});
function crc32c(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  const out = Buffer.alloc(4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return out.toString('base64');
}

/** Files are named by a hash of the key, so a key can never point outside the folder. */
const filesFor = (key) => {
  const base = path.join(FILES, createHash('sha256').update(key).digest('hex'));
  return { data: `${base}.bin`, meta: `${base}.json` };
};
function readMeta(key) {
  try {
    return JSON.parse(fs.readFileSync(filesFor(key).meta, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}
function store(key, bytes, contentType) {
  const now = new Date().toISOString();
  const meta = {
    kind: 'storage#object',
    id: `${BUCKET}/${key}`,
    name: key,
    bucket: BUCKET,
    contentType: contentType || 'application/octet-stream',
    size: String(bytes.length),
    crc32c: crc32c(bytes),
    md5Hash: createHash('md5').update(bytes).digest('base64'),
    generation: String(Date.now()),
    metageneration: '1',
    timeCreated: now,
    updated: now,
  };
  const file = filesFor(key);
  fs.writeFileSync(file.data, bytes);
  fs.writeFileSync(file.meta, JSON.stringify(meta, null, 2));
  return meta;
}

/** The two parts of a multipart/related upload: JSON metadata, then the file itself. */
function parseUpload(body, contentType) {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType ?? '')?.[1];
  if (!boundary) return null;
  const mark = Buffer.from(`--${boundary}`);
  const blank = Buffer.from('\r\n\r\n');
  const first = body.indexOf(mark);
  const second = body.indexOf(mark, first + mark.length);
  const last = body.lastIndexOf(Buffer.from(`\r\n--${boundary}--`));
  if (first < 0 || second < 0 || last <= second) return null;
  const metaStart = body.indexOf(blank, first) + blank.length;
  const dataStart = body.indexOf(blank, second) + blank.length;
  if (metaStart > second || dataStart > last + blank.length || dataStart < second) return null;
  const partType = /content-type:\s*([^\r\n]+)/i.exec(body.subarray(second, dataStart).toString('latin1'))?.[1];
  const meta = JSON.parse(body.subarray(metaStart, second).toString('utf8').trim() || '{}');
  return { name: meta.name, contentType: meta.contentType ?? partType, bytes: body.subarray(dataStart, Math.max(dataStart, last)) };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) throw Object.assign(new Error('File too large for the local stand-in'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}
const fail = (res, status, message) => json(res, status, { error: { code: status, message, errors: [{ message, reason: 'local' }] } });

async function handle(req, res) {
  if (req.headers.host !== `127.0.0.1:${PORT}`) return fail(res, 403, 'Local stand-in: wrong host');
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const segments = url.pathname.replace(/^\/storage\/v1(?=\/)/, '').split('/').slice(1).map(decodeURIComponent);

  // POST /upload/storage/v1/b/<bucket>/o?uploadType=multipart&name=<key>
  if (req.method === 'POST' && url.pathname.startsWith('/upload/storage/v1/b/')) {
    const body = await readBody(req);
    if (segments[4] !== BUCKET) return fail(res, 404, 'No such bucket in the local stand-in');
    if (url.searchParams.get('uploadType') !== 'multipart') return fail(res, 501, 'Only simple uploads work locally');
    const upload = parseUpload(body, req.headers['content-type']);
    const key = url.searchParams.get('name') || upload?.name;
    if (!upload || !key) return fail(res, 400, 'Unreadable upload');
    return json(res, 200, store(key, upload.bytes, upload.contentType));
  }

  const [b, bucket, o, key, action, b2, toBucket, o2, toKey] = segments;
  if (b !== 'b' || o !== 'o' || !key) {
    req.resume();
    return fail(res, 501, 'Not supported by the local stand-in');
  }
  req.resume();
  if (bucket !== BUCKET) return fail(res, 404, 'No such bucket in the local stand-in');
  const meta = readMeta(key);

  if (req.method === 'POST' && action === 'rewriteTo' && b2 === 'b' && o2 === 'o' && toKey && segments.length === 9) {
    if (toBucket !== BUCKET) return fail(res, 404, 'No such bucket in the local stand-in');
    if (!meta) return fail(res, 404, 'No such object');
    const copy = store(toKey, fs.readFileSync(filesFor(key).data), meta.contentType);
    return json(res, 200, { kind: 'storage#rewriteResponse', done: true, totalBytesRewritten: copy.size, objectSize: copy.size, resource: copy });
  }
  if (segments.length !== 4) return fail(res, 501, 'Not supported by the local stand-in');

  if (req.method === 'GET') {
    if (!meta) return fail(res, 404, 'No such object');
    if (url.searchParams.get('alt') !== 'media') return json(res, 200, meta);
    const bytes = fs.readFileSync(filesFor(key).data);
    if (req.headers.range) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      if (!range) return fail(res, 501, 'This kind of partial read is not supported by the local stand-in');
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : Infinity, bytes.length - 1);
      if (start > end) return fail(res, 416, 'Range outside the file');
      const part = bytes.subarray(start, end + 1);
      res.writeHead(206, { 'content-type': meta.contentType, 'content-length': part.length, 'content-range': `bytes ${start}-${end}/${bytes.length}` });
      return res.end(part);
    }
    res.writeHead(200, {
      'content-type': meta.contentType,
      'content-length': bytes.length,
      'x-goog-hash': `crc32c=${meta.crc32c},md5=${meta.md5Hash}`,
      'x-goog-stored-content-encoding': 'identity',
    });
    return res.end(bytes);
  }
  if (req.method === 'DELETE') {
    if (!meta) return fail(res, 404, 'No such object');
    fs.rmSync(filesFor(key).meta);
    fs.rmSync(filesFor(key).data, { force: true });
    return res.writeHead(204).end();
  }
  return fail(res, 501, 'Not supported by the local stand-in');
}

const server = http.createServer((req, res) => {
  // Method and status only: object keys can identify a person's documents.
  res.on('finish', () => {
    if (res.statusCode >= 400) console.warn(`spin-storage-local: ${req.method} answered ${res.statusCode}`);
  });
  handle(req, res).catch((err) => {
    console.error(`spin-storage-local: ${req.method} failed: ${err.code ?? err.message}`);
    if (res.headersSent) res.destroy();
    else fail(res, err.status ?? 500, 'Local stand-in error');
  });
});
server.on('error', (err) => {
  console.error(`spin-storage-local: cannot listen on 127.0.0.1:${PORT} (${err.code})`);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`spin-storage-local: file storage on 127.0.0.1:${PORT}, saving under ${FILES}. Local tests only.`);
});
