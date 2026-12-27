import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { ToExtension, ToWebview } from './types';

const strip = (msg: ToWebview): ToWebview => (msg.type === 'token:state' && msg.full ? { type: 'token:state', preview: msg.preview, exp: msg.exp } : msg);

let server: Server | undefined;
let secret = '';
let port = 0;
let dist = '';
const clients = new Set<ServerResponse>();

const browserUrl = () => (server ? `http://127.0.0.1:${port}/view/${secret}/` : undefined);

export function postBrowser(msg: ToWebview) {
  const data = `data: ${JSON.stringify(strip(msg))}\n\n`;
  for (const res of clients) res.write(data);
}

export function stopBrowser() {
  for (const res of clients) res.end();
  clients.clear();
  server?.close();
  server = undefined;
  secret = '';
  port = 0;
}

/** Local page for the diagram. Bound to 127.0.0.1; the secret is in the path. */
export async function startBrowser(assetDir: string, onMsg: (msg: ToExtension) => void) {
  if (server) return browserUrl()!;
  dist = assetDir;
  secret = randomBytes(16).toString('hex');
  const s = createServer((req, res) => void serve(req, res, onMsg));
  s.headersTimeout = 10_000;
  await new Promise<void>((ok, fail) => s.once('error', fail).listen(0, '127.0.0.1', ok));
  server = s;
  port = (s.address() as { port: number }).port;
  return browserUrl()!;
}

async function serve(req: IncomingMessage, res: ServerResponse, onMsg: (msg: ToExtension) => void) {
  const host = req.headers.host ?? '';
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return res.writeHead(403).end();
  const origin = req.headers.origin;
  if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return res.writeHead(403).end();
  const path = (req.url ?? '').split('?')[0];
  const prefix = `/view/${secret}`;
  if (!path.startsWith(`${prefix}/`) && path !== prefix) return res.writeHead(404).end();
  if (path === prefix) return res.writeHead(302, { location: `${prefix}/` }).end();
  const file = path.slice(prefix.length + 1);
  if (req.method === 'GET' && (file === '' || file === 'index.html')) {
    const html = readFileSync(join(dist, 'host.html'), 'utf8').replace('<!--HOST_BRIDGE-->', '');
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
  }
  if (req.method === 'GET' && (file === 'webview.js' || file === 'webview.css')) {
    const type = file.endsWith('.js') ? 'text/javascript' : 'text/css';
    return res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(readFileSync(join(dist, file)));
  }
  if (req.method === 'GET' && file === 'events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'POST' && file === 'msg') {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((bytes += buf.length) > 1_048_576) return res.writeHead(413).end();
      chunks.push(buf);
    }
    try {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ToExtension;
      if (!msg || typeof msg.type !== 'string' || msg.type === 'token:reveal') return res.writeHead(400).end();
      onMsg(msg);
      return res.writeHead(204).end();
    } catch {
      return res.writeHead(400).end();
    }
  }
  res.writeHead(404).end();
}
