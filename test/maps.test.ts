import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { afterRun, canOpenRequest, codeMapOpen, findEntry, flowRoot, paintRun, rankCall, retryResolve } from '../src/maps';
import type { MethodNode, SavedFlow } from '../src/types';

const box = (id: string, name: string, extra: Partial<MethodNode> = {}): MethodNode => ({
  id,
  name,
  detail: '',
  uri: id,
  range: { start: 0, end: 1 },
  code: '',
  external: false,
  isInterface: false,
  ...extra,
});

test('run keeps Code map, retries a failed draw, and opens Request map only when that map is selected', () => {
  assert.equal(afterRun('code', true, true, true), 'keep');
  assert.equal(afterRun('code', true, false, true), 'retry');
  assert.equal(afterRun('request', true, true, true), 'request');
  assert.equal(afterRun('code', false, true, true), 'request');
  assert.equal(afterRun('code', true, false, false), 'request');
});

test('Code map re-opens the entry before a stale root', () => {
  assert.equal(codeMapOpen(true, true), 'entry');
  assert.equal(codeMapOpen(true, false), 'entry');
  assert.equal(codeMapOpen(false, true), 'root');
  assert.equal(codeMapOpen(false, false), 'none');
});

test('Code map finds the endpoint that belongs to a request', () => {
  const list = ['POST /api/Auth/login', 'GET /api/orders/{id}', 'GET /api/orders/mine', 'GET /users/:id'].map((label) => ({ label }));
  assert.equal(findEntry(list, 'POST /api/Auth/login')?.label, 'POST /api/Auth/login');
  assert.equal(findEntry(list, 'POST api/auth/login/')?.label, 'POST /api/Auth/login');
  assert.equal(findEntry(list, 'GET /api/orders/42')?.label, 'GET /api/orders/{id}');
  assert.equal(findEntry(list, 'GET /api/orders/mine')?.label, 'GET /api/orders/mine');
  assert.equal(findEntry(list, 'GET /users/7')?.label, 'GET /users/:id');
  assert.equal(findEntry(list, 'DELETE /api/orders/42'), undefined);
  assert.equal(findEntry(list), undefined);
});

test('a request with no matching endpoint starts its Code map at the first method it ran', () => {
  const flow: SavedFlow = {
    root: 'span:http',
    nodes: [box('repo', 'Find'), box('span:http', 'GET', { uri: '', spanOnly: true }), box('mw', 'Auth', { pipeline: true }), box('ctl', 'Get')],
    edges: [
      { from: 'span:http', to: 'mw', callSiteLines: [] },
      { from: 'mw', to: 'ctl', callSiteLines: [] },
      { from: 'ctl', to: 'repo', callSiteLines: [] },
      { from: 'repo', to: 'ctl', callSiteLines: [] },
    ],
    expanded: [],
    pinned: [],
  };
  assert.equal(flowRoot(flow)?.id, 'ctl');
  assert.equal(flowRoot({ ...flow, edges: [] }), undefined);
});

test('Code map still shows a request whose first box is not the code root', () => {
  const code = { nodes: [box('ctl', 'Get')], edges: [], expanded: ['ctl'] };
  const sql = box('span:sql', 'SELECT Users', { uri: '', spanOnly: true });
  const flow = (root: MethodNode): SavedFlow => ({
    root: root.id,
    nodes: [root, sql],
    edges: [{ from: root.id, to: sql.id, callSiteLines: [] }],
    expanded: [root.id],
    pinned: [],
    timeline: [{ id: root.id, start: 0, end: 5 }],
  });
  const folded = paintRun('ctl', code, flow(box('span:http', 'GET /x', { uri: '', spanOnly: true, timing: '5.0 ms' })));
  assert.equal(folded.nodes.find((n) => n.id === 'ctl')?.timing, '5.0 ms');
  assert.equal(folded.nodes.find((n) => n.id === 'ctl')?.name, 'Get');
  assert.ok(!folded.nodes.some((n) => n.id === 'span:http'));
  assert.deepEqual(folded.edges.map((e) => `${e.from}>${e.to}`), ['ctl>span:sql']);
  assert.equal(folded.timeline?.[0].id, 'ctl');
  const moved = paintRun('ctl', code, flow(box('old', 'Get')));
  assert.ok(moved.edges.some((e) => e.from === 'ctl' && e.to === 'old'));
});

test('every way of opening a request tells Code map which endpoint it belongs to', () => {
  const ext = readFileSync('src/extension.ts', 'utf8');
  assert.match(ext, /requestMap = \{ flow, label: request\.label, linked: codeLabel === request\.label \}/);
  assert.match(ext, /requestMap = \{ flow: shown\.flow, note, label:/);
  assert.match(ext, /requestMap = \{ flow, label: verb && path/);
  assert.match(ext, /requestMap = flow\.timeline \? \{ flow \} : undefined/);
  assert.match(ext, /if \(req && !req\.linked\)[\s\S]*findEntry\([\s\S]*flowRoot\(req\.flow\)[\s\S]*codeMapOpen\(/);
  assert.match(ext, /flowlens\.showFlow[\s\S]{0,400}codeEntry = codeLabel = undefined/);
});

test('method endpoints retry resolve; inline lambdas do not', () => {
  assert.equal(retryResolve('method'), true);
  assert.equal(retryResolve('handlerRef'), true);
  assert.equal(retryResolve('inline'), false);
});

test('Request map turns on after a recorded run or when a request map is shown', () => {
  assert.equal(canOpenRequest(true), true);
  assert.equal(canOpenRequest(false), false);
  assert.equal(canOpenRequest(false, true), true);
  assert.equal(canOpenRequest(undefined, false, true), true);
  assert.equal(canOpenRequest(), false);
});

test('Code map keeps unused methods and paints timings plus SQL onto the methods that ran', () => {
  const login = box('login', 'Login');
  const unused = box('unused', 'Health');
  const handle = box('handle', 'Handle');
  const sql = box('span:sql', 'SELECT Users', { spanOnly: true, timing: '4.0 ms', heat: 0.8 });
  const request: SavedFlow = {
    root: 'login',
    nodes: [
      { ...login, timing: '12.0 ms', heat: 0.2 },
      { ...handle, timing: '9.0 ms', heat: 1 },
      sql,
    ],
    edges: [
      { from: 'login', to: 'handle', callSiteLines: [] },
      { from: 'handle', to: 'span:sql', callSiteLines: [] },
    ],
    expanded: ['login', 'handle'],
    pinned: [],
    timeline: [{ id: 'login', start: 0, end: 12 }],
  };
  const painted = paintRun('login', {
    nodes: [login, unused, handle],
    edges: [
      { from: 'login', to: 'unused', callSiteLines: [4] },
      { from: 'login', to: 'handle', callSiteLines: [8] },
    ],
    expanded: ['login'],
  }, request);
  assert.equal(painted.root, 'login');
  assert.equal(painted.nodes.find((n) => n.id === 'login')?.timing, '12.0 ms');
  assert.equal(painted.nodes.find((n) => n.id === 'handle')?.heat, 1);
  assert.equal(painted.nodes.find((n) => n.id === 'unused')?.timing, undefined);
  assert.equal(painted.nodes.find((n) => n.id === 'span:sql')?.spanOnly, true);
  assert.equal(painted.nodes.find((n) => n.id === 'span:sql')?.timing, '4.0 ms');
  assert.ok(painted.edges.some((e) => e.from === 'login' && e.to === 'unused'));
  assert.deepEqual(painted.edges.find((e) => e.from === 'login' && e.to === 'handle')?.callSiteLines, [8]);
  assert.ok(painted.edges.some((e) => e.from === 'handle' && e.to === 'span:sql'));
  assert.deepEqual(painted.expanded.sort(), ['handle', 'login']);
  assert.equal(painted.timeline?.[0].id, 'login');
});

test('Code map paint copies warnings and still adds a recorded method the code tree missed', () => {
  const login = box('login', 'Login');
  const repo = box('repo', 'FindUser', { timing: '3.0 ms', warnings: ['Ran 4× in one request'], error: 'timeout', stats: { calls: 1, avg: 3, min: 3, max: 3 } });
  const painted = paintRun(
    'login',
    { nodes: [login], edges: [], expanded: ['login'] },
    { root: 'login', nodes: [{ ...login, timing: '8.0 ms' }, repo], edges: [{ from: 'login', to: 'repo', callSiteLines: [] }], expanded: ['login'], pinned: [], timeline: [] },
  );
  assert.equal(painted.nodes.find((n) => n.id === 'repo')?.warnings?.[0], 'Ran 4× in one request');
  assert.equal(painted.nodes.find((n) => n.id === 'repo')?.error, 'timeout');
  assert.equal(painted.nodes.find((n) => n.id === 'repo')?.stats?.avg, 3);
  assert.ok(painted.edges.some((e) => e.from === 'login' && e.to === 'repo'));
});

test('Code map sorts calls by code line; Request map sorts the slowest call first', () => {
  assert.ok(rankCall('code', 1, [8], true) > rankCall('code', 0.1, [4], true));
  assert.ok(rankCall('request', 1, [8], true) < rankCall('request', 0.1, [4], true));
  assert.ok(rankCall('request', 1, [8], false) > rankCall('request', 0.1, [4], false));
});

test('diagram still expands the code map root and keeps the map switch wired', () => {
  const web = readFileSync('webview/main.tsx', 'utf8');
  const ext = readFileSync('src/extension.ts', 'utf8');
  assert.match(web, /graph:init[\s\S]*node:expand/);
  assert.match(web, /canOpenRequest\(!!m\.flow\.timeline/);
  assert.match(web, />\s*Code map\s*</);
  assert.match(web, />\s*Request map\s*</);
  assert.match(web, /rankCall\(mapView/);
  assert.match(web, /timing: n\.timing \?\? had\.timing/);
  assert.match(ext, /afterRun\(mapView/);
  assert.match(ext, /if \(next === 'keep'\) return void paintCode/);
  assert.match(ext, /open\(\{ type: 'graph:load', flow, view: 'request'/);
  assert.match(ext, /flow: requestMap\.flow[\s\S]*view: 'request'/);
  assert.match(ext, /requestMap \? paintCode\(\) : openRoot/);
  assert.match(ext, /codeWithRun\(/);
  assert.match(ext, /paintCode\(/);
  assert.match(ext, /codeMapOpen\(/);
  assert.match(ext, /retryResolve\(e\.kind\)/);
  assert.match(readFileSync('src/graph.ts', 'utf8'), /provideOutgoingCalls[\s\S]*callsFromCode/);
  assert.match(readFileSync('src/recording.ts', 'utf8'), /export async function codeWithRun/);
});

test('FlowLens: Open shows a blank diagram without picking an endpoint first', () => {
  const pkg = readFileSync('package.json', 'utf8');
  const ext = readFileSync('src/extension.ts', 'utf8');
  const web = readFileSync('webview/main.tsx', 'utf8');
  assert.match(pkg, /"command": "flowlens\.open"/);
  assert.match(ext, /registerCommand\('flowlens\.open'/);
  assert.match(ext, /graph:blank/);
  assert.doesNotMatch(ext, /flowlens\.open[\s\S]{0,80}openRoot|flowlens\.open[\s\S]{0,80}openEntry/);
  assert.match(web, /graph:blank/);
  assert.match(web, /Pick an endpoint to draw the map/);
});

test('Open in Browser is wired and the browser never gets token reveal', () => {
  assert.match(readFileSync('package.json', 'utf8'), /"command": "flowlens\.openBrowser"/);
  assert.match(readFileSync('src/extension.ts', 'utf8'), /registerCommand\('flowlens\.openBrowser'/);
  assert.match(readFileSync('src/extension.ts', 'utf8'), /case 'view:browser'/);
  assert.match(readFileSync('webview/main.tsx', 'utf8'), /view:browser/);
  assert.match(readFileSync('src/browser.ts', 'utf8'), /listen\(0, '127\.0\.0\.1'/);
  assert.match(readFileSync('src/browser.ts', 'utf8'), /token:reveal/);
  assert.match(readFileSync('src/extension.ts', 'utf8'), /Copy link/);
  assert.doesNotMatch(readFileSync('src/extension.ts', 'utf8'), /panel\.onDidDispose\([\s\S]*stopBrowser\(\)/);
});

test('method boxes have an Open button that jumps to the editor', () => {
  const web = readFileSync('webview/main.tsx', 'utf8');
  assert.match(web, /title="Open in editor"/);
  assert.match(web, /!d\.spanOnly && \([\s\S]*node:open/);
  assert.match(web, />\s*Open\s*</);
  assert.match(readFileSync('src/extension.ts', 'utf8'), /case 'node:open'/);
});
