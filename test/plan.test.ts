import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localTool, startMcp, stopMcp } from '../src/mcp';
import { isRequest, traces } from '../src/otlp';
import { happyPrompt } from '../src/paths';
import { checkRecording, ensureRecording, forgetAll, loadPlan, rec, updatePlan, type RunUi } from '../src/request';
import { announce } from '../src/windows';
import { commands, settings, window, workspace } from './vscode';

test('recording check gates agent runs, and agent runs are kept as a test plan', async () => {
  let records = false;
  const hits: string[] = [];
  const app = createServer((req, res) => {
    const traceId = String(req.headers.traceparent).split('-')[1];
    hits.push(req.url!);
    if (records) traces.set(traceId, [{ traceId, spanId: 's', parentId: '', name: 'GET', start: 0, end: 1000, attrs: { 'url.path': req.url! } }]);
    res.writeHead(req.url === '/flowlens-check' ? 404 : 200).end('{}');
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
  const secrets = new Map<string, string>();
  const state = new Map<string, unknown>([['flowlens.baseUrl', base]]);
  const ctx = {
    extension: { packageJSON: { version: '1' } },
    storageUri: { fsPath: mkdtempSync(join(tmpdir(), 'flowlens-plan-')) },
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) },
    workspaceState: { get: (k: string, d?: unknown) => state.get(k) ?? d, update: async (k: string, v: unknown) => void (v === undefined ? state.delete(k) : state.set(k, v)) },
  } as never;
  const ui: RunUi = { record: async () => true, show: () => {}, result: () => {}, token: () => {} };
  const answers: (string | undefined)[] = [];
  let asked = 0;
  const ran: string[] = [];
  Object.assign(window, { showWarningMessage: async () => (asked++, answers.shift()) });
  Object.assign(commands, { executeCommand: async (c: string) => void ran.push(c) });
  const file = join(process.env.FLOWLENS_HOME!, 'ShopController.cs');
  writeFileSync(file, '[Route("api/shop")]\npublic class ShopController {\n  [HttpGet("a")]\n  public void A() {}\n  [HttpPost("b")]\n  public void B() {}\n}\n');
  workspace.findFiles = async (glob?: string) => (String(glob).includes('cs,go') ? [{ path: file, fsPath: file, scheme: 'file', toString: () => `file://${file}` }] : []);
  settings.set('mcp.port', 47329);
  await startMcp(ctx, ui);
  try {
    assert.equal(await checkRecording(base, ui, 200), 'off');
    assert.equal(await checkRecording('http://127.0.0.1:1', ui, 200), 'down');
    assert.equal(await checkRecording('http://example.com', ui, 200), 'down');
    assert.equal(isRequest([{ traceId: 't', spanId: 's', parentId: '', name: '', start: 0, end: 1, attrs: { 'url.path': '/flowlens-check' } }]), false);

    // Two agent runs at once: one question, and nothing is sent when the user goes to fix it.
    hits.length = 0;
    answers.push('Copy setup');
    const both = await Promise.all([localTool('flowlens_run', { endpoint: 'GET /api/shop/a' }), localTool('flowlens_run', { endpoint: 'GET /api/shop/a' })]);
    assert.ok(both.every((a) => a.isError && /Stopped before sending/.test(a.text)));
    assert.equal(asked, 1);
    assert.deepEqual(hits, ['/flowlens-check']);
    assert.deepEqual(ran, ['flowlens.copySetup']);

    records = true;
    assert.match((await localTool('flowlens_status', {})).text, /Recording check: passed/);
    assert.equal(rec.state, 'on');
    assert.equal(traces.size, 0, 'the check leaves no recording behind');

    const pw = ['hunter', '2'].join('');
    answers.push('Allow writes this session');
    assert.match((await localTool('flowlens_run', { endpoint: 'POST /api/shop/b', body: `{"password":"${pw}"}` })).text, /Recorded and saved/);
    await Promise.all([1, 2].map((n) => localTool('flowlens_run', { endpoint: 'GET /api/shop/a', path: `/api/shop/a?n=${n}` })));
    const plan = await loadPlan(ctx);
    assert.equal(plan.runs.length, 3);
    assert.equal(plan.runs[0].body, `{"password":"${pw}"}`);
    assert.ok(!String(state.get('flowlens.plan')).includes('shop'), 'encrypted');

    // After 24 h secrets are gone; after 30 days the plan is gone.
    await updatePlan(ctx, (p) => ({ ...p, steps: [{ label: 'POST /api/shop/b', body: `{"password":"${pw}"}` }] }));
    const now = Date.now;
    const saved = state.get('flowlens.plan');
    Date.now = () => now() + 25 * 3_600_000;
    const old = await loadPlan(ctx);
    Date.now = now;
    assert.equal(old.runs.length, 2);
    assert.ok(old.steps[0].needs && !old.steps[0].body);
    Date.now = () => now() + 31 * 86_400_000;
    assert.equal((await loadPlan(ctx)).runs.length, 0);
    Date.now = now;
    state.set('flowlens.plan', saved);

    // A new agent session starts a new plan.
    await updatePlan(ctx, (p) => ({ ...p, fresh: true }));
    await localTool('flowlens_run', { endpoint: 'GET /api/shop/a' });
    assert.equal((await loadPlan(ctx)).runs.length, 1);
    assert.equal((await localTool('flowlens_set_happy_paths', { steps: '[{"label":"GET /nope"}]' })).isError, true);

    records = false;
    answers.push('Continue without recording');
    assert.equal(await ensureRecording(base, ui, true), true);
    const before = asked;
    assert.equal(await ensureRecording(base, ui), true);
    assert.equal(asked, before);

    await forgetAll(ctx);
    assert.equal(state.has('flowlens.plan'), false);
  } finally {
    stopMcp();
    app.close();
  }
});

test('the recorder key survives reloads and the light and Rerun are wired', () => {
  announce(1234, false, 'abc');
  const entry = readFileSync(join(process.env.FLOWLENS_HOME!, 'windows', `${process.pid}.json`), 'utf8');
  assert.equal(JSON.parse(entry).hook, 'ba7816bf8f01cfea');
  assert.ok(!entry.includes('"abc"'));
  announce(undefined, false);
  assert.match(readFileSync('src/extension.ts', 'utf8'), /ctx\.secrets\.get\(keyName\)/);
  assert.match(readFileSync('agents/dotnet/StartupHook.cs', 'utf8'), /TryGetProperty\("hook"/);
  const web = readFileSync('webview/main.tsx', 'utf8');
  for (const s of ['rec:check', 'plan:rerun', 'paths:open', 'Recording off']) assert.ok(web.includes(s), s);
  assert.match(happyPrompt([], false, 'Shop'), /project "Shop"/);
});
