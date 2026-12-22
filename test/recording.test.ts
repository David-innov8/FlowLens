import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Span } from '../src/otlp';
import { timings, traceFlow } from '../src/recording';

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
