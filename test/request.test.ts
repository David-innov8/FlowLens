import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { traces } from '../src/otlp';
import { run, saveToken, type RunUi } from '../src/request';
import type { RunResult } from '../src/types';

const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = `${part({ alg: 'HS256' })}.${part({ sub: 'u1', exp: 2_000_000_000 })}.sig`;

test('run: login token is saved and sent, 401 asks for a token, every result is kept per endpoint', async () => {
  // Fake app: /login returns a JWT, /me needs it. Each call "records" itself under the trace id FlowLens sent.
  const server = createServer((req, res) => {
    const traceId = String(req.headers.traceparent).split('-')[1];
    traces.set(traceId, [{ traceId, spanId: 's', parentId: '', name: `${req.method} ${req.url}`, start: 0, end: 1000, attrs: { 'url.path': req.url! } }]);
    const allowed = req.url === '/login' || req.headers.authorization === `Bearer ${jwt}`;
    res.writeHead(allowed ? 200 : 401, { 'content-type': 'application/json' });
    res.end(req.url === '/login' ? JSON.stringify({ data: { accessToken: jwt } }) : allowed ? '{"name":"Ada"}' : '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;

  const secrets = new Map<string, string>();
  const state = new Map<string, unknown>();
  const ctx = {
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) },
    workspaceState: { get: (k: string, d?: unknown) => state.get(k) ?? d, update: async (k: string, v: unknown) => void state.set(k, v) },
  } as never;
  const results: RunResult[] = [];
  let tokenUpdates = 0;
  let shown = 0;
  const ui: RunUi = { record: async () => true, show: () => shown++, result: (r) => results.push(r), token: () => tokenUpdates++ };
  const call = (label: string, verb: string, path: string) => run(ctx, { label, verb, url: base + path, body: verb === 'POST' ? '{"email":"a@b.c"}' : '', times: 1 }, ui);

  try {
    await call('GET /me', 'GET', '/me');
    assert.equal(results[0].needsToken, true);
    assert.equal(results[0].ok, false);
    assert.match(results[0].summary, /1× 401 · avg \d+ ms · without token/);

    await call('POST /login', 'POST', '/login');
    assert.equal(secrets.get('flowlens.token'), jwt);
    assert.equal(tokenUpdates, 1);
    assert.match(results[1].summary, /without token · 🔑 login token saved/);
    assert.match(results[1].body, /"accessToken": "/); // pretty-printed
    assert.equal(results[1].recorded, true);

    await call('GET /me', 'GET', '/me');
    assert.equal(results[2].ok, true);
    assert.match(results[2].summary, /1× 200 .* · with token/);
    assert.match(results[2].sent, new RegExp(`authorization: Bearer ${jwt.slice(0, 6)}…`));
    assert.ok(!results[2].sent.includes(jwt)); // never the whole token
    assert.equal(shown, 3);

    const saved = state.get('flowlens.requests') as Record<string, { result: RunResult }>;
    assert.deepEqual(Object.keys(saved), ['GET /me', 'POST /login']);
    assert.equal(saved['GET /me'].result.ok, true);

    await saveToken(ctx, '  Bearer abc.def.ghi ');
    assert.equal(secrets.get('flowlens.token'), 'abc.def.ghi');
    await saveToken(ctx, '');
    assert.equal(secrets.has('flowlens.token'), false);
  } finally {
    server.close();
  }
});
