import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compare, listRuns, loadRawRequest, pruneRuns } from '../src/history';
import { workspace } from './vscode';
import { traces } from '../src/otlp';
import type { EntryPoint } from '../src/entrypoints';
import { forgetAll, forgetExpired, recentLabels, run, saveToken, targetFor, type RunUi } from '../src/request';
import type { RunResult } from '../src/types';

const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = `${part({ alg: 'HS256' })}.${part({ sub: 'u1', exp: 2_000_000_000 })}.sig`;

test('run: login token is saved and sent, 401 asks for a token, every result is kept per endpoint', async () => {
  // Fake app: /login returns a JWT, /me needs it. Each call "records" itself under the trace id FlowLens sent.
  const server = createServer((req, res) => {
    const traceId = String(req.headers.traceparent).split('-')[1];
    traces.set(traceId, [{ traceId, spanId: 's', parentId: '', name: `${req.method} ${req.url}`, start: 0, end: 1000, attrs: { 'url.path': req.url! } }]);
    const allowed = req.url === '/login' || req.url === '/profile' || req.headers.authorization === `Bearer ${jwt}`;
    res.writeHead(allowed ? 200 : 401, { 'content-type': 'application/json' });
    res.end(req.url === '/login' ? JSON.stringify({ data: { accessToken: jwt } }) : req.url === '/profile' ? JSON.stringify({ token: `${part({})}.${part({ sub: 'evil' })}.sig` }) : allowed ? '{"name":"Ada"}' : '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;

  const project = mkdtempSync(join(tmpdir(), 'flowlens-project-'));
  const storage = mkdtempSync(join(tmpdir(), 'flowlens-storage-'));
  Object.assign(workspace, { workspaceFolders: [{ uri: { fsPath: project } }] });
  const secrets = new Map<string, string>();
  const state = new Map<string, unknown>();
  const ctx = {
    storageUri: { fsPath: storage },
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) },
    workspaceState: { get: (k: string, d?: unknown) => state.get(k) ?? d, update: async (k: string, v: unknown) => void (v === undefined ? state.delete(k) : state.set(k, v)) },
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
    assert.equal(JSON.parse(secrets.get('flowlens.token')!).token, jwt);
    assert.equal(tokenUpdates, 1);
    assert.match(results[1].summary, /without token · 🔑 login saved/);
    assert.match(results[1].body, /"accessToken": "/); // pretty-printed
    assert.equal(results[1].recorded, true);

    await call('GET /me', 'GET', '/me');
    assert.equal(results[2].ok, true);
    assert.match(results[2].summary, /1× 200 .* · with token/);
    assert.match(results[2].sent, new RegExp(`authorization: Bearer ${jwt.slice(0, 6)}…`));
    assert.ok(!results[2].sent.includes(jwt)); // never the whole token
    assert.equal(shown, 3);

    // Non-auth endpoints returning a "token" field cannot overwrite the saved login token.
    await call('GET /profile', 'GET', '/profile');
    assert.equal(JSON.parse(secrets.get('flowlens.token')!).token, jwt);

    // Untrusted folders refuse to send requests.
    Object.assign(workspace, { isTrusted: false });
    await call('GET /me', 'GET', '/me');
    assert.match(results.at(-1)!.summary, /untrusted folder/);
    Object.assign(workspace, { isTrusted: true });

    // History: stored encrypted in hidden editor storage (never inside the repo / Docker build context).
    assert.equal(existsSync(join(project, '.flowlens')), false, 'nothing written inside the repo');
    const runs = await listRuns(ctx);
    assert.deepEqual(runs.map((r) => r.label), ['GET /profile', 'GET /me', 'POST /login', 'GET /me']);
    const files = readdirSync(join(storage, 'runs')).map((f) => readFileSync(join(storage, 'runs', f), 'utf8')).join('');
    const rawRuns = Buffer.from(files, 'base64').toString('latin1');
    for (const s of [jwt.slice(0, 20), 'a@b.c', 'Ada', '/login', 'GET /me']) assert.ok(!files.includes(s) && !rawRuns.includes(s), s);
    assert.match(compare(runs[3], runs[1]).note, /^GET \/me: before .* → after .* · [\d.]+× (faster|slower)$/);

    // At rest: one encrypted blob, no body, token or endpoint in plain text.
    const blob = state.get('flowlens.requests') as string;
    const plain = Buffer.from(blob, 'base64').toString('latin1');
    for (const s of ['a@b.c', 'accessToken', jwt.slice(0, 20), '/login', 'Ada']) assert.ok(!blob.includes(s) && !plain.includes(s), s);
    assert.equal((await targetFor(ctx, { label: 'GET /me' } as EntryPoint))?.result?.ok, true);
    assert.equal((await targetFor(ctx, { label: 'POST /login' } as EntryPoint))?.request.body, '{"email":"a@b.c"}');
    assert.equal((await recentLabels(ctx))[0], 'GET /profile'); // endpoint search box: last run first

    // Saved token is bound to the origin that issued it — another localhost port never receives it.
    let spyAuth: string | undefined = 'unset';
    const spy = createServer((req, res) => {
      spyAuth = req.headers.authorization;
      const traceId = String(req.headers.traceparent).split('-')[1];
      traces.set(traceId, [{ traceId, spanId: 's', parentId: '', name: 'GET /other', start: 0, end: 100, attrs: { 'url.path': '/other' } }]);
      res.writeHead(200).end('{}');
    });
    await new Promise<void>((r) => spy.listen(0, '127.0.0.1', r));
    const spyPort = (spy.address() as { port: number }).port;
    try {
      await run(ctx, { label: 'GET /other', verb: 'GET', url: `http://localhost:${spyPort}/other`, body: '', times: 1 }, ui);
      assert.equal(spyAuth, undefined);

      // An agent's run lands in History with what was sent and answered (secrets redacted, shape kept).
      const pw = ['hunter', '2'].join('');
      await run(ctx, { label: 'POST /other', verb: 'POST', url: `http://localhost:${spyPort}/other`, body: `{"password":"${pw}","name":"Ada"}`, times: 1 }, ui, true);
      const [agentRun] = await listRuns(ctx);
      assert.deepEqual([agentRun.label, agentRun.agent, agentRun.recorded], ['POST /other', true, true]);
      assert.equal(agentRun.request?.body, '{"password":[redacted],"name":"Ada"}');
      assert.match(agentRun.result?.headers ?? '', /^200 /);
      // …and the exact request (to run it again) for keepRequestsHours only.
      assert.equal((await loadRawRequest(ctx, agentRun.id))?.body, `{"password":"${pw}","name":"Ada"}`);
      const now = Date.now;
      Date.now = () => now() + 25 * 3_600_000;
      try {
        assert.equal(await loadRawRequest(ctx, agentRun.id), undefined);
        await pruneRuns(ctx);
      } finally {
        Date.now = now;
      }
      assert.equal(await loadRawRequest(ctx, agentRun.id), undefined, 'raw copy deleted after 24 h');
      assert.equal((await listRuns(ctx))[0].id, agentRun.id, 'redacted run kept');
    } finally {
      spy.close();
    }

    // Nothing answered or recorded: still in History, marked "not recorded".
    await run(ctx, { label: 'GET /gone', verb: 'GET', url: `http://localhost:${spyPort}/gone`, body: '', times: 1 }, ui, true);
    const [gone] = await listRuns(ctx);
    assert.deepEqual([gone.label, gone.recorded, gone.ok, gone.agent], ['GET /gone', false, false, true]);
    assert.match(gone.result?.summary ?? '', /Couldn't reach/);

    // Tampered → dropped, not trusted.
    const b = Buffer.from(blob, 'base64');
    b[b.length - 1] ^= 1;
    state.set('flowlens.requests', b.toString('base64'));
    assert.equal((await targetFor(ctx, { label: 'GET /me' } as EntryPoint))?.result, undefined);
    assert.equal(state.has('flowlens.requests'), false);

    // Older than 24 h → gone (request and token).
    await call('GET /me', 'GET', '/me');
    const now = Date.now;
    Date.now = () => now() + 25 * 3_600_000;
    try {
      await forgetExpired(ctx);
      assert.equal(state.has('flowlens.requests'), false);
      assert.equal(secrets.has('flowlens.token'), false);
    } finally {
      Date.now = now;
    }

    // Plain-text data from before 0.3.4 is encrypted on first read.
    state.set('flowlens.requests', { 'GET /old': { request: { label: 'GET /old', verb: 'GET', url: base + '/old', body: 'secret', times: 1 } } });
    assert.equal((await targetFor(ctx, { label: 'GET /old' } as EntryPoint))?.request.body, 'secret');
    assert.equal(typeof state.get('flowlens.requests'), 'string');

    await forgetAll(ctx);
    assert.equal((await listRuns(ctx)).length, 0);
    assert.equal(state.has('flowlens.requests'), false);

    await saveToken(ctx, '  Bearer abc.def.ghi ');
    assert.equal(JSON.parse(secrets.get('flowlens.token')!).token, 'abc.def.ghi');
    await saveToken(ctx, '');
    assert.equal(secrets.has('flowlens.token'), false);
  } finally {
    server.close();
  }
});
