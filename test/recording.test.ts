import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Span } from '../src/otlp';
import { timings, traceFlow } from '../src/recording';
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
  assert.equal(box('SELECT').timing, '×3 · 9.0 ms avg'); // 3 queries per run, (12 + 6) / 2 ms
  assert.equal(box('SELECT').heat, 1); // most own time
  assert.match(box('SELECT').warnings![0], /Ran 3× in one request/);
  assert.match(box('GET /orders').warnings![0], /2 outgoing HTTP calls ran one after another/);
  assert.equal(box('GET users').warnings, undefined);

  const second = await traceFlow([run(1_000)], timings(first));
  assert.equal(second.nodes.find((n) => n.name === 'SELECT')!.timing, '×3 · 3.0 ms (-6.0)');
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
  assert.deepEqual(box('SELECT').stats, { calls: 3, avg: 3, min: 2, max: 4 });
  assert.equal(box('GET prices').error, '1 of 3 runs failed: Timeout');
  assert.equal(box('GET prices').code, 'http://prices/1');
  assert.equal(box('GET users').error, undefined);
  // Median run = the failing one (3 ms queries); times in ms from the start of the request.
  assert.deepEqual(flow.timeline!.find((s) => s.id === box('GET prices').id), { id: box('GET prices').id, start: 2.5, end: 3.5, error: true });
  assert.deepEqual(flow.timeline!.filter((s) => s.id === box('SELECT').id).map((s) => [s.start, s.end]), [[4, 7], [9, 12], [14, 17]]);
});
