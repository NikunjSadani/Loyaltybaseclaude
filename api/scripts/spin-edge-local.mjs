#!/usr/bin/env node
/**
 * LOCAL ONLY: stand-in for the Cloudflare edge worker (cloudflare-worker/worker.js), so an ordinary browser on this
 * laptop is a trusted visitor. Browser -> 127.0.0.1:3210 (this) -> the web app on 3200 -> the API on 4200.
 *
 * Like the worker, it strips x-edge-secret, x-edge-client-ip and cf-* from the browser and stamps its own values, and
 * turns redirects to the web app's own address back to the browser's address. Unlike the worker it keeps the port in
 * x-forwarded-host: locally the browser's Origin has a port, and Next refuses a form action when the two differ.
 *
 *   node api/scripts/spin-edge-local.mjs [--port 3210] [--web-port 3200]
 *
 * EDGE_SECRET is read from api/.env and never printed. See platform/docs/plans/SPIN-LOCAL-RUNBOOK.md.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import { isIP } from 'node:net';
import { parseArgs, parseEnv } from 'node:util';

const { values } = parseArgs({
  options: { port: { type: 'string', default: '3210' }, 'web-port': { type: 'string', default: '3200' } },
});
const PORT = Number(values.port);
const WEB_PORT = Number(values['web-port']);

const secret = (parseEnv(fs.readFileSync(new URL('../.env', import.meta.url), 'utf8')).EDGE_SECRET ?? '').trim();
if (!secret) {
  console.error('spin-edge-local: EDGE_SECRET is missing from api/.env');
  process.exit(1);
}

/** Only local names: a public site whose name is pointed at 127.0.0.1 must not get through with our secret. */
const isLocalHost = (host) => /^(?:[a-z0-9-]+\.)*localhost(?::\d+)?$|^127\.0\.0\.1(?::\d+)?$/i.test(host ?? '');

function forwardedHeaders(req) {
  const headers = { ...req.headers };
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-edge-') || name.startsWith('cf-')) delete headers[name];
  }
  const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  headers['x-forwarded-host'] = req.headers.host;
  headers['x-forwarded-proto'] = 'http';
  headers['x-edge-secret'] = secret;
  if (isIP(ip)) headers['x-edge-client-ip'] = ip;
  return headers;
}

const toWebApp = (req) =>
  http.request({ host: 'localhost', port: WEB_PORT, method: req.method, path: req.url, headers: forwardedHeaders(req), agent: false });

/** A redirect to the web app's own address goes back to the address the browser is using. Others are left alone. */
function publicLocation(location, host) {
  try {
    const url = new URL(location);
    if (Number(url.port) !== WEB_PORT || !isLocalHost(url.host)) return location;
    return `http://${host}${url.pathname}${url.search}${url.hash}`;
  } catch {
    return location; // relative: the browser resolves it against its own address
  }
}

const server = http.createServer((req, res) => {
  if (!isLocalHost(req.headers.host)) {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('Local test addresses only.\n');
    return;
  }
  const upstream = toWebApp(req);
  upstream.on('response', (answer) => {
    const headers = { ...answer.headers };
    if (headers.location) headers.location = publicLocation(headers.location, req.headers.host);
    res.writeHead(answer.statusCode, answer.statusMessage, headers);
    answer.on('error', () => res.destroy());
    answer.pipe(res);
  });
  upstream.on('error', (err) => {
    if (res.headersSent) return res.destroy();
    res
      .writeHead(502, { 'content-type': 'text/plain', connection: 'close' })
      .end(`The web app on port ${WEB_PORT} did not answer (${err.code ?? 'error'}).\n`);
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});

// Websockets: next dev uses one to refresh the page.
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  if (!isLocalHost(req.headers.host)) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  const upstream = toWebApp(req);
  const statusAndHeaders = (answer) => {
    let text = `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\n`;
    for (let i = 0; i < answer.rawHeaders.length; i += 2) text += `${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}\r\n`;
    return `${text}\r\n`;
  };
  upstream.on('upgrade', (answer, webSocket, webHead) => {
    webSocket.on('error', () => socket.destroy());
    webSocket.on('close', () => socket.destroy());
    socket.on('close', () => webSocket.destroy());
    socket.write(statusAndHeaders(answer));
    if (webHead.length) socket.write(webHead);
    if (head.length) webSocket.write(head);
    webSocket.pipe(socket).pipe(webSocket);
  });
  upstream.on('response', (answer) => {
    answer.resume();
    socket.end(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nConnection: close\r\n\r\n`);
  });
  upstream.on('error', () => socket.destroy());
  upstream.end();
});

server.on('error', (err) => {
  console.error(`spin-edge-local: cannot listen on 127.0.0.1:${PORT} (${err.code})`);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`spin-edge-local: http://<client>.localhost:${PORT} -> web app on port ${WEB_PORT}. Local tests only.`);
});
