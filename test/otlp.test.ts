import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeJson, decodeProtobuf, isRequest, redact, startRecording, stopRecording, traces, type Span } from '../src/otlp';

const span = (attrs: Span['attrs'], over: Partial<Span> = {}): Span => ({
  traceId: 't',
  spanId: 's',
  parentId: '',
  name: 'x',
  start: 0,
  end: 0,
  attrs,
  ...over,
});

// Tiny protobuf writer for building OTLP payloads by hand.
const varint = (n: number) => {
  const b: number[] = [];
  for (; n > 127; n = Math.floor(n / 128)) b.push((n & 127) | 128);
  return [...b, n];
};
const field = (no: number, bytes: number[]) => [...varint(no * 8 + 2), ...varint(bytes.length), ...bytes];
const text = (s: string) => [...Buffer.from(s)];
const fixed64 = (no: number, n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return [...varint(no * 8 + 1), ...b];
};
const kv = (key: string, value: number[]) => field(1, field(1, text(key)).concat(field(2, value)));

test('decodes OTLP protobuf', () => {
  const sp = [
    ...field(1, [0xab, 0xcd]),
    ...field(2, [0x01]),
    ...field(5, text('GET /wallets/{id}')),
    ...fixed64(7, 2_000_000n),
    ...fixed64(8, 5_000_000n),
    ...field(9, field(1, text('http.route')).concat(field(2, field(1, text('wallets/{id}'))))),
    ...field(9, field(1, text('code.lineno')).concat(field(2, [...varint(3 * 8), ...varint(42)]))),
  ];
  // ExportTraceServiceRequest{ ResourceSpans{ Resource{ attributes }, ScopeSpans{ Span } } }
  const body = field(1, [...field(1, kv('service.name', field(1, text('api')))), ...field(2, field(2, sp))]);
  const [s] = decodeProtobuf(new Uint8Array(body));
  assert.equal(s.traceId, 'abcd');
  assert.equal(s.name, 'GET /wallets/{id}');
  assert.equal(s.start, 2000);
  assert.equal(s.end, 5000);
  assert.equal(s.attrs['http.route'], 'wallets/{id}');
  assert.equal(s.attrs['code.lineno'], 42);
  assert.equal(s.attrs['service.name'], 'api');
});

test('decodes OTLP JSON', () => {
  const [s] = decodeJson(
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] },
          scopeSpans: [{ spans: [{ traceId: 't1', spanId: 's1', name: 'q', startTimeUnixNano: '1000000', endTimeUnixNano: '3000000', attributes: [{ key: 'n', value: { intValue: '7' } }] }] }],
        },
      ],
    }),
  );
  assert.deepEqual(s, { traceId: 't1', spanId: 's1', parentId: '', name: 'q', start: 1000, end: 3000, attrs: { 'service.name': 'api', n: 7 } });
});

test('decodes failed spans: status message, else the exception message', () => {
  const status = (message: string) => field(15, [...(message ? field(2, text(message)) : []), ...varint(3 * 8), ...varint(2)]);
  const exception = field(11, [...field(2, text('exception')), ...field(3, field(1, text('exception.message')).concat(field(2, field(1, text('NullRef')))))]);
  const body = field(1, field(2, [...field(2, [...field(5, text('a')), ...status('boom')]), ...field(2, [...field(5, text('b')), ...exception, ...status('')]), ...field(2, field(5, text('ok')))]));
  assert.deepEqual(decodeProtobuf(new Uint8Array(body)).map((s) => s.error), ['boom', 'NullRef', undefined]);

  const [s] = decodeJson(
    JSON.stringify({
      resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 't', spanId: 's', name: 'q', startTimeUnixNano: '0', endTimeUnixNano: '0', status: { code: 'STATUS_CODE_ERROR' }, events: [{ name: 'exception', attributes: [{ key: 'exception.message', value: { stringValue: 'Timeout' } }] }] }] }] }],
    }),
  );
  assert.equal(s.error, 'Timeout');
  assert.equal(redact({ ...s, error: 'No user a@b.com' }).error, 'No user {email}');
});

test('isRequest: real requests yes, health checks / outgoing calls / jobs no', () => {
  assert.ok(isRequest([span({ 'http.route': 'api/wallets/{id}' })]));
  assert.ok(isRequest([span({ 'url.path': '/api/pay' })]));
  assert.ok(!isRequest([span({ 'url.path': '/health' })]));
  assert.ok(!isRequest([span({ 'http.route': 'healthz' })]));
  assert.ok(!isRequest([span({ 'url.path': '/api/ready' })]));
  assert.ok(!isRequest([span({ 'url.path': '/x', 'url.full': 'http://other/x' })]));
  assert.ok(!isRequest([span({ 'db.statement': 'SELECT 1' })]));
});

test('redact hides secrets but keeps the shape', () => {
  const { attrs } = redact(
    span({
      'db.statement': "SELECT * FROM users WHERE email = 'a@b.com' AND pin = 123456 LIMIT 10",
      'url.full': 'https://api/x?token=abc&page=2',
      'http.request.header.authorization': 'Bearer xyz',
      'db.password': 'hunter2',
      'http.route': 'api/users/{id}',
      'code.lineno': 12,
    }),
  );
  assert.equal(attrs['db.statement'], "SELECT * FROM users WHERE email = '?' AND pin = ? LIMIT 10");
  assert.equal(attrs['url.full'], 'https://api/x?token=?&page=?');
  assert.equal(attrs['http.request.header.authorization'], '[redacted]');
  assert.equal(attrs['db.password'], '[redacted]');
  assert.equal(attrs['http.route'], 'api/users/{id}');
  assert.equal(attrs['code.lineno'], 12);
});

test('redact hides emails and long numbers in paths and span names', () => {
  const s = redact(span({ 'url.path': '/users/john.doe@mail.com/cards/4111111111111111', 'user.email': 'x@y.z', 'http.route': 'users/{email}' }, { name: 'GET /users/john.doe@mail.com' }));
  assert.equal(s.name, 'GET /users/{email}');
  assert.equal(s.attrs['url.path'], '/users/{email}/cards/{n}');
  assert.equal(s.attrs['user.email'], '[redacted]');
  assert.equal(s.attrs['http.route'], 'users/{email}');
});

test('receiver: health checks cannot push out real requests', async () => {
  const port = 43000 + Math.floor(Math.random() * 1000);
  await startRecording(port, '127.0.0.1', true, () => {});
  const send = (traceId: string, path: string) =>
    fetch(`http://127.0.0.1:${port}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceSpans: [
          { scopeSpans: [{ spans: [{ traceId, spanId: '1', name: path, startTimeUnixNano: '0', endTimeUnixNano: '0', attributes: [{ key: 'url.path', value: { stringValue: path } }] }] }] },
        ],
      }),
    });
  try {
    await send('real', '/api/pay');
    for (let i = 0; i < 120; i++) await send(`h${i}`, '/health');
    assert.ok(traces.has('real'));
    assert.ok(traces.size <= 51);
  } finally {
    stopRecording();
  }
  assert.equal(traces.size, 0, 'stopping forgets the recording');
});

test('receiver: the same span from the .NET hook and the app\'s own exporter is kept once, with both attribute sets', async () => {
  const port = 44000 + Math.floor(Math.random() * 1000);
  await startRecording(port, '127.0.0.1', true, () => {});
  const send = (key: string, value: string) =>
    fetch(`http://127.0.0.1:${port}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 't', spanId: 's', name: 'POST', startTimeUnixNano: '0', endTimeUnixNano: '0', attributes: [{ key, value: { stringValue: value } }] }] }] }],
      }),
    });
  try {
    await send('flowlens.stack', '/app/Repo.cs:12');
    await send('http.route', 'api/pay');
    assert.equal(traces.get('t')!.length, 1);
    assert.deepEqual(traces.get('t')![0].attrs, { 'flowlens.stack': '/app/Repo.cs:12', 'http.route': 'api/pay' });
  } finally {
    stopRecording();
  }
});
