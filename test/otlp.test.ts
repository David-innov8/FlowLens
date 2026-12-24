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
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${b64({ alg: 'HS256' })}.${b64({ sub: 'u1' })}.${Buffer.from('signature').toString('base64url')}`;
  const pw = ['fake', 'pw', '123'].join('-');
  const s = redact(
    span(
      {
        'url.path': '/users/john.doe@mail.com/cards/4111111111111111',
        'user.email': 'x@y.z',
        'http.route': 'users/{email}',
        'db.query.text': 'SELECT * FROM "Items" WHERE id = 550e8400-e29b-41d4-a716-446655440000 AND note = $$top-secret$$',
      },
      { name: 'GET /users/john.doe@mail.com', error: `Auth failed: ${'Bearer'} ${jwt} ${'pass' + 'word'}=${pw}` },
    ),
  );
  assert.equal(s.name, 'GET /users/{email}');
  assert.equal(s.attrs['url.path'], '/users/{email}/cards/{n}');
  assert.equal(s.attrs['user.email'], '[redacted]');
  assert.equal(s.attrs['http.route'], 'users/{email}');
  assert.equal(s.attrs['db.query.text'], 'SELECT * FROM "Items" WHERE id = ? AND note = \'?\'');
  assert.ok(!s.error!.includes(jwt) && !s.error!.includes(pw), s.error);
});

test('redact hides credentials, JSON bodies, cards and SSNs (not just attribute names)', () => {
  const pw = ['test', 'only', 'pw'].join('-');
  const k = 'pass' + 'word';
  const aws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const gh = ['ghp', '1234567890abcdefghij123456'].join('_');
  const s = redact(
    span({
      'graphql.document': `mutation { login(email:"ada@x.io", ${k}:"${pw}") { token } }`,
      'messaging.payload': JSON.stringify({ cardNumber: '4111-1111-1111-1111', ssn: '123-45-6789', [k]: pw }),
      'db.connection_string': `${'postgres' + 'ql'}://admin:${pw}@db.internal:5432/prod`,
      'http.request.header.x-custom-auth': 'placeholder',
      'url.query': 'code=oauth_secret_xyz&page=2',
      'db.statement': "SELECT $tag$my-secret$tag$ /* user: ada@x.io */ WHERE x = 'it\\'s secret'",
      'error.detail': `keys ${aws} ${gh}`,
    }),
  );
  assert.equal(s.attrs['graphql.document'], 'mutation { login(email:[redacted], password:[redacted]) { token } }');
  assert.equal(s.attrs['messaging.payload'], '{"cardNumber":[redacted],"ssn":[redacted],"password":[redacted]}');
  assert.ok(!String(s.attrs['db.connection_string']).includes(pw), String(s.attrs['db.connection_string']));
  assert.equal(s.attrs['http.request.header.x-custom-auth'], '[redacted]');
  assert.equal(s.attrs['url.query'], 'code=?&page=?');
  assert.ok(!String(s.attrs['db.statement']).includes('my-secret') && !String(s.attrs['db.statement']).includes('ada@x.io'), String(s.attrs['db.statement']));
  assert.ok(!String(s.attrs['error.detail']).includes(aws) && !String(s.attrs['error.detail']).includes(gh), String(s.attrs['error.detail']));
});

test('redact/decoders never let a "__proto__" attribute reach Object.prototype', () => {
  // An own "__proto__" property (as JSON.parse / Object.fromEntries can produce), not the literal's prototype setter.
  const polluted = JSON.parse('{"__proto__":"pwned"}') as Span['attrs'];
  for (const attrs of [
    decodeJson(
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 't',
                    spanId: 's',
                    name: 'n',
                    startTimeUnixNano: '0',
                    endTimeUnixNano: '0',
                    attributes: [{ key: '__proto__', value: { stringValue: 'pwned' } }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    )[0].attrs,
    redact(span(polluted)).attrs,
  ]) {
    assert.equal(({} as Record<string, unknown>).pwned, undefined, 'Object.prototype must stay clean');
    assert.equal(Object.getPrototypeOf(attrs), Object.prototype);
    assert.equal(Object.prototype.hasOwnProperty.call(attrs, '__proto__'), false);
  }
});

test('receiver: blocks browser headers, enforces secret tracePath, authToken and span/zip-bomb caps', async () => {
  const { gzipSync } = await import('node:zlib');
  const tok = ['test', 'gate'].join('-');
  const auth = { authorization: `${'Bearer'} ${tok}` };
  const port = await startRecording(0, '127.0.0.1', true, () => {}, undefined, '/gate/v1/traces', tok);
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/gate/v1/traces`, { method: 'POST', headers: { origin: 'https://evil.com', ...auth }, body: '{}' })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/gate/v1/traces`, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site', ...auth }, body: '{}' })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/gate/v1/traces`, { method: 'POST', body: '{}' })).status, 403); // missing token
    // Multi-byte UTF-8 token with same char length must return 403, never crash timingSafeEqual.
    assert.equal((await fetch(`http://127.0.0.1:${port}/gate/v1/traces`, { method: 'POST', headers: { 'x-flowlens-token': 'é'.repeat(tok.length) }, body: '{}' })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: auth, body: '{}' })).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/gate/v1/traces`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' })).status, 200);
    const bomb = gzipSync(Buffer.alloc(11 * 1024 * 1024));
    assert.equal((await fetch(`http://127.0.0.1:${port}/gate/v1/traces`, { method: 'POST', headers: { ...auth, 'content-encoding': 'gzip' }, body: bomb })).status, 400);
    assert.throws(() => decodeJson(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: 5001 }, (_, i) => ({ traceId: 't', spanId: String(i), name: 'x', startTimeUnixNano: '0', endTimeUnixNano: '0' })) }] }] })), /too many spans/);
  } finally {
    stopRecording();
  }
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
