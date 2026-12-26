import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Span } from '../src/otlp';
import { hookBlocker, timings, traceFlow } from '../src/recording';
import { docs } from './vscode';
import { describeToken } from '../src/request';

// One request: 2 HTTP calls one after another, then the same SQL 3× (N+1). Times in µs.
const run = (sqlMicros: number): Span[] => {
  const s = (spanId: string, parentId: string, name: string, start: number, end: number, attrs: Span['attrs'] = {}): Span => ({
    traceId: 't',
    spanId,
    parentId,
    name,
    start,
    end,
    attrs,
  });
  return [
    s('root', '', 'GET /orders', 0, 20_000),
    s('h1', 'root', 'GET users', 1_000, 2_000, { 'url.full': 'http://users/1' }),
    s('h2', 'root', 'GET prices', 2_500, 3_500, { 'url.full': 'http://prices/1' }),
    ...[0, 1, 2].map((i) => s(`q${i}`, 'root', 'SELECT', 4_000 + i * 5_000, 4_000 + i * 5_000 + sqlMicros, { 'db.statement': 'SELECT * FROM items WHERE id = ?' })),
  ];
};

test('recorded runs: averages, heat, N+1 and one-after-another warnings, before/after diff', async () => {
  const first = await traceFlow([run(4_000), run(2_000)]);
  const box = (name: string) => first.nodes.find((n) => n.name === name)!;
  assert.equal(box('SELECT items').timing, '×3 · 9.0 ms avg'); // 3 queries per run, (12 + 6) / 2 ms; named after the SQL
  assert.equal(box('SELECT items').heat, 1); // most own time
  assert.match(box('SELECT items').warnings![0], /Ran 3× in one request/);
  assert.match(box('GET /orders').warnings![0], /2 outgoing HTTP calls ran one after another/);
  assert.equal(box('GET /orders').timing, '20.0 ms avg · 9 ms in code'); // 20 − 2 HTTP − 9 SQL
  assert.equal(box('GET users').warnings, undefined);

  const second = await traceFlow([run(1_000)], timings(first));
  assert.equal(second.nodes.find((n) => n.name === 'SELECT items')!.timing, '×3 · 3.0 ms (-6.0)');
});

test('recorded runs: the call stack sent with a SQL span adds the methods between the request and the query', async () => {
  docs.set('/app/api.go', { text: 'func Pay() {\n  svc.Charge()\n}', methods: [{ name: 'Pay', start: 0, end: 2 }] });
  docs.set('/app/svc.go', { text: 'func Charge() {\n  repo.Load()\n}\nfunc Load() {\n  db.Query()\n}', methods: [{ name: 'Charge', start: 0, end: 2 }, { name: 'Load', start: 3, end: 5 }] });
  const s = (spanId: string, parentId: string, name: string, start: number, end: number, attrs: Span['attrs']): Span => ({ traceId: 't', spanId, parentId, name, start, end, attrs });
  const flow = await traceFlow([
    [
      s('req', '', 'POST /pay', 0, 10_000, { 'code.filepath': '/app/api.go', 'code.lineno': 1 }),
      s('q', 'req', 'UNKNOWN', 2_000, 6_000, { 'db.query.text': 'SELECT * FROM "Accounts"', 'flowlens.stack': '/app/api.go:2\n/app/svc.go:2\n/app/svc.go:5' }),
    ],
  ]);
  const id = (name: string) => flow.nodes.find((n) => n.name === name)!.id;
  assert.deepEqual(
    flow.edges.map((e) => [e.from, e.to]),
    [
      [id('Pay'), id('Charge')],
      [id('Charge'), id('Load')],
      [id('Load'), id('SELECT Accounts')],
    ],
  );
  assert.equal(flow.nodes.find((n) => n.name === 'Load')!.timing, '4.0 ms in SQL/HTTP');
  assert.equal(flow.nodes.find((n) => n.name === 'Pay')!.timing, '10.0 ms · 6 ms in code');
});

test('recorded runs: different queries one after another warn on the method that makes them; slow-everywhere SQL means a far-away database', async () => {
  docs.set('/app/login.go', { text: 'func Login() {\n  svc.Check()\n}', methods: [{ name: 'Login', start: 0, end: 2 }] });
  docs.set('/app/check.go', {
    text: 'func Check() {\n  a.Promoters()\n  b.Teams()\n}\nfunc Promoters() {\n  db.Query()\n}\nfunc Teams() {\n  db.Query()\n}',
    methods: [{ name: 'Check', start: 0, end: 3 }, { name: 'Promoters', start: 4, end: 6 }, { name: 'Teams', start: 7, end: 9 }],
  });
  const s = (spanId: string, start: number, end: number, sql: string, stack: string): Span => ({
    traceId: 't', spanId, parentId: 'req', name: 'twists', start, end, attrs: { 'db.query.text': sql, 'flowlens.stack': stack },
  });
  const flow = await traceFlow([
    [
      { traceId: 't', spanId: 'req', parentId: '', name: 'POST /login', start: 0, end: 2_000_000, attrs: { 'code.filepath': '/app/login.go', 'code.lineno': 1 } },
      s('q1', 10_000, 735_000, 'SELECT * FROM promoters', '/app/login.go:2\n/app/check.go:2\n/app/check.go:6'),
      s('q2', 740_000, 1_190_000, 'SELECT * FROM teams', '/app/login.go:2\n/app/check.go:3\n/app/check.go:9'),
    ],
  ]);
  const box = (name: string) => flow.nodes.find((n) => n.name === name)!;
  assert.match(box('Check').warnings![0], /^2 SQL queries ran one after another \(SELECT promoters, SELECT teams\) — could they be one query.*IDbContextFactory/);
  assert.equal(box('Promoters').warnings, undefined);
  assert.match(box('Login').warnings![0], /fastest SQL query took 450 ms — the database looks far away/);
});

test('.NET hook only for .NET 8+ apps and SDKs', () => {
  assert.equal(hookBlocker(['<TargetFramework>net9.0</TargetFramework>', '<TargetFrameworks>netstandard2.0;net10.0</TargetFrameworks>']), undefined);
  assert.equal(hookBlocker(['<TargetFramework>net48</TargetFramework>']), undefined); // .NET Framework ignores the hook
  assert.equal(hookBlocker(['<TargetFramework>net9.0</TargetFramework>', '<TargetFrameworks>net8.0;net6.0</TargetFrameworks>']), 'a project targets net6.0');
  assert.equal(hookBlocker(['<TargetFramework>netcoreapp3.1</TargetFramework>']), 'a project targets netcoreapp3.1');
  assert.equal(hookBlocker(['<TargetFramework>net8.0</TargetFramework>'], '{ "sdk": { "version": "7.0.410" } }'), 'global.json pins .NET SDK 7');
  assert.equal(
    hookBlocker([
      '<Project Sdk="Microsoft.NET.Sdk"><TargetFramework>net6.0</TargetFramework></Project>',
      '<Project Sdk="Microsoft.NET.Sdk.Web"><TargetFramework>net8.0</TargetFramework></Project>',
    ]),
    undefined,
  );
});

test('token: shortened for display, expiry read from the JWT', () => {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${part({ alg: 'HS256' })}.${part({ sub: 'u1', exp: 2_000_000_000 })}.signature123`;
  assert.deepEqual(describeToken(jwt), { preview: `${jwt.slice(0, 6)}…e123`, exp: 2_000_000_000_000 });
  assert.deepEqual(describeToken('opaque-api-key-0123456789'), { preview: 'opaque…6789', exp: undefined });
  assert.deepEqual(describeToken('short'), { preview: '•••••', exp: undefined });
  assert.deepEqual(describeToken(undefined), {});
});

test('recorded runs: per-call stats, failures and the playback timeline of the typical run', async () => {
  const failing = run(3_000).map((s) => (s.spanId === 'h2' ? { ...s, error: 'Timeout' } : s));
  const flow = await traceFlow([run(4_000), failing, run(2_000)]);
  const box = (name: string) => flow.nodes.find((n) => n.name === name)!;
  assert.deepEqual(box('SELECT items').stats, { calls: 3, avg: 3, min: 2, max: 4 });
  assert.equal(box('GET prices').error, '1 of 3 runs failed: Timeout');
  assert.equal(box('GET prices').code, 'http://prices/1');
  assert.equal(box('GET users').error, undefined);
  // Median run = the failing one (3 ms queries); times in ms from the start of the request.
  assert.deepEqual(flow.timeline!.find((s) => s.id === box('GET prices').id), { id: box('GET prices').id, start: 2.5, end: 3.5, error: true });
  assert.deepEqual(flow.timeline!.filter((s) => s.id === box('SELECT items').id).map((s) => [s.start, s.end]), [[4, 7], [9, 12], [14, 17]]);
});
