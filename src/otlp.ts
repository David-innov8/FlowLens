import { timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import * as zlib from 'node:zlib';

export type Span = {
  traceId: string;
  spanId: string;
  parentId: string;
  name: string;
  start: number; // µs since epoch
  end: number;
  attrs: Record<string, string | number | boolean>;
  error?: string; // span status = error: message, exception text or "error"
};

export const traces = new Map<string, Span[]>();
const MAX_REQUESTS = 100;
const MAX_OTHER = 50; // health checks, background jobs: kept separately so they can't push out real requests
let servers: http.Server[] = [];

/** A trace that started as an incoming HTTP request — not a health check, background job or outgoing call. */
export function isRequest(spans: Span[]) {
  const ids = new Set(spans.map((s) => s.spanId));
  const root = spans.find((s) => !ids.has(s.parentId));
  const a = root?.attrs ?? {};
  const path = String(a['http.route'] ?? a['url.path'] ?? a['http.target'] ?? '');
  const server = a['http.route'] !== undefined || (path !== '' && a['url.full'] === undefined);
  return server && !/(^|\/)(health\w*|healthz|flowlens-check|ready|readiness|live|liveness|ping|metrics)(\/|$)/i.test(path);
}

const same = (a: string, b: string) => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

// Attribute names that hold secrets/personal data: the value is thrown away whole.
const secretKey =
  /pass(word|wd)?|secret|token|authorization|cookie|api[-_.]?key|credential|session|email|phone|bearer|jwt|private[-_.]?key|client[-_.]?secret|account[-_.]?key|shared[-_.]?access[-_.]?key|otp|passcode|ssn|social[-_.]?security|card[-_.]?number|iban|(^|[._-])auth([._-]|$)|^(enduser|user)\./i;
// Key names whose *value* is scrubbed in place, so the shape of a JSON body/SQL/URL survives: password: "…" → password: "[redacted]".
const SECRET_KV =
  /((?:pass(?:word|wd)?|pwd|secret|token|api[-_.]?key|credential|session[-_.]?id|account[-_.]?key|shared[-_.]?access[-_.]?key|otp|passcode|cvv|ssn|card[-_.]?number|iban|account[-_.]?number|private[-_.]?key|client[-_.]?secret|email|auth)\s*["']?\s*[:=]\s*)(?!'?\?'?(?:[&#\s,)]|$))(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^\s;,&?#)'"]+)/gi;
// Emails, JWTs, auth headers, credentials in URLs, cloud/API keys, PEM blocks, key=value secrets, card/SSN numbers and long numbers in paths, names and errors.
export const redactText = (v: string) =>
  v
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted-key]')
    .replace(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+\b/g, '[redacted]')
    .replace(/\b(bearer|basic)\s+[\w.~+/-]+=*/gi, '$1 [redacted]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[redacted]')
    // scheme://user:password@host → scheme://[redacted]@host (before the email rule, which would eat the password)
    .replace(/([a-z][\w+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(SECRET_KV, '$1[redacted]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '{ssn}')
    .replace(/\b\d{4}([ -])\d{4}\1\d{4}\1\d{1,4}\b/g, '{card}')
    .replace(/[^\s/?&=@]+@[^\s/?&=]+\.\w+/g, '{email}')
    .replace(/\b\d{6,}\b/g, '{n}');

/** Assigns only plain keys, so an attribute named "__proto__" can never reach Object.prototype. */
function setAttr(attrs: Span['attrs'], key: string, value: string | number | boolean) {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
  Object.defineProperty(attrs, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Hides likely secrets/personal data: sensitive attributes, SQL literals, query-string values, emails/long numbers in paths. */
export function redact(s: Span): Span {
  const attrs: Span['attrs'] = {};
  for (const [k, v] of Object.entries(s.attrs)) {
    if (secretKey.test(k)) setAttr(attrs, k, '[redacted]');
    else if (typeof v !== 'string') setAttr(attrs, k, v);
    else if (/^db\.(statement|query\.text)$/.test(k))
      setAttr(
        attrs,
        k,
        redactText(
          v
            .replace(/'(?:[^'\\]|\\.|'')*'|(\$[A-Za-z_]\w*\$|\$\$)[\s\S]*?\1/g, "'?'")
            .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b0x[0-9a-f]{8,}\b|\b\d{4,}\b/gi, '?'),
        ),
      );
    else if (/^(url\.(full|query|path)|http\.(url|target))$/.test(k))
      setAttr(attrs, k, redactText(v.replace(k === 'url.query' ? /(^|[?&])([^=&#]+)=[^&#]*/g : /([?&])([^=&#]+)=[^&#]*/g, '$1$2=?')));
    else setAttr(attrs, k, redactText(v));
  }
  return { ...s, name: redactText(s.name), attrs, ...(s.error && { error: redactText(s.error) }) };
}

function evict() {
  const all = [...traces.entries()];
  const requests = all.filter(([, spans]) => isRequest(spans));
  const other = all.filter(([, spans]) => !isRequest(spans));
  // Oldest first (Map keeps insertion order); never evict the newest trace, its root span may still be on its way.
  for (const [id] of requests.slice(0, Math.max(0, requests.length - MAX_REQUESTS))) traces.delete(id);
  for (const [id] of other.slice(0, Math.max(0, other.length - MAX_OTHER)).filter(([id]) => id !== all.at(-1)?.[0])) traces.delete(id);
}

type Field = { no: number; n: number; bytes: Uint8Array };

const MAX_SPANS = 5000;
const MAX_FIELDS = 20_000;

/** Minimal protobuf reader: enough to walk OTLP ExportTraceServiceRequest. */
function fields(b: Uint8Array, depth = 0): Field[] {
  if (depth > 8) throw new Error('protobuf nesting too deep');
  const out: Field[] = [];
  let i = 0;
  const varint = () => {
    let n = 0;
    let mul = 1;
    let steps = 0;
    let byte: number;
    do {
      if (i >= b.length || ++steps > 10) throw new Error('truncated or oversized protobuf varint');
      byte = b[i++];
      n += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return n;
  };
  while (i < b.length) {
    if (out.length >= MAX_FIELDS) throw new Error('too many protobuf fields');
    const tag = varint();
    const wire = tag & 7;
    const f: Field = { no: Math.floor(tag / 8), n: 0, bytes: new Uint8Array() };
    if (wire === 0) f.n = varint();
    else if (wire === 1 || wire === 5 || wire === 2) {
      const len = wire === 1 ? 8 : wire === 5 ? 4 : varint();
      if (len < 0 || i + len > b.length) throw new Error('truncated protobuf field');
      f.bytes = b.subarray(i, i + len);
      i += len;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
    out.push(f);
  }
  return out;
}

const str = (b: Uint8Array) => Buffer.from(b).toString('utf8');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const micros = (b: Uint8Array) => Number(view(b).getBigUint64(0, true) / 1000n);

function keyValue(b: Uint8Array, depth = 0): [string, string | number | boolean] {
  let key = '';
  let value: string | number | boolean = '';
  for (const f of fields(b, depth + 1)) {
    if (f.no === 1) key = str(f.bytes);
    if (f.no === 2)
      for (const v of fields(f.bytes, depth + 2)) {
        if (v.no === 1) value = str(v.bytes);
        if (v.no === 2) value = !!v.n;
        if (v.no === 3) value = v.n;
        if (v.no === 4) value = view(v.bytes).getFloat64(0, true);
      }
  }
  return [key, value];
}

export function decodeProtobuf(body: Uint8Array): Span[] {
  const spans: Span[] = [];
  for (const rs of fields(body, 0)) {
    if (rs.no !== 1) continue;
    const resource: Span['attrs'] = {};
    for (const f of fields(rs.bytes, 1)) {
      if (f.no === 1) for (const a of fields(f.bytes, 2)) if (a.no === 1) { const [k, v] = keyValue(a.bytes, 2); setAttr(resource, k, v); }
      if (f.no !== 2) continue;
      for (const sp of fields(f.bytes, 2)) {
        if (sp.no !== 2) continue;
        if (spans.length >= MAX_SPANS) throw new Error('too many spans in one request');
        const s: Span = { traceId: '', spanId: '', parentId: '', name: '', start: 0, end: 0, attrs: { ...resource } };
        let exception: string | undefined;
        let failed = false;
        let message = '';
        for (const p of fields(sp.bytes, 3)) {
          if (p.no === 1) s.traceId = hex(p.bytes);
          if (p.no === 2) s.spanId = hex(p.bytes);
          if (p.no === 4) s.parentId = hex(p.bytes);
          if (p.no === 5) s.name = str(p.bytes);
          if (p.no === 7) s.start = micros(p.bytes);
          if (p.no === 8) s.end = micros(p.bytes);
          if (p.no === 9) { const [k, v] = keyValue(p.bytes, 3); setAttr(s.attrs, k, v); }
          if (p.no === 11) {
            // Event "exception" → exception.message
            const ev = fields(p.bytes, 4);
            if (ev.some((f) => f.no === 2 && str(f.bytes) === 'exception'))
              for (const a of ev) if (a.no === 3) exception ??= keyValue(a.bytes, 4)[0] === 'exception.message' ? String(keyValue(a.bytes, 4)[1]) : undefined;
          }
          if (p.no === 15) {
            const st = fields(p.bytes, 4);
            failed = st.some((f) => f.no === 3 && f.n === 2);
            message = str(st.find((f) => f.no === 2)?.bytes ?? new Uint8Array());
          }
        }
        if (failed) s.error = message || exception || String(s.attrs['error.type'] ?? 'error');
        spans.push(s);
      }
    }
  }
  return spans;
}

type JsonKV = { key: string; value: { stringValue?: string; boolValue?: boolean; intValue?: string | number; doubleValue?: number } };
type JsonSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: JsonKV[];
  status?: { code?: number | string; message?: string };
  events?: { name: string; attributes?: JsonKV[] }[];
};
type JsonRequest = { resourceSpans?: { resource?: { attributes?: JsonKV[] }; scopeSpans?: { spans?: JsonSpan[] }[] }[] };

const jsonAttrs = (kvs: JsonKV[] = []) => {
  const attrs: Span['attrs'] = {};
  for (const kv of kvs) {
    if (!kv || typeof kv.key !== 'string') continue;
    const v = kv.value ?? {};
    setAttr(attrs, kv.key, v.stringValue ?? v.boolValue ?? Number(v.intValue ?? v.doubleValue ?? 0));
  }
  return attrs;
};

const safeMicros = (ns: string | number | undefined) => {
  try {
    return Number(BigInt(ns ?? 0) / 1000n);
  } catch {
    return 0;
  }
};

export function decodeJson(text: string): Span[] {
  const spans = ((JSON.parse(text) as JsonRequest).resourceSpans ?? []).flatMap((rs) => {
    const resource = jsonAttrs(rs.resource?.attributes);
    return (rs.scopeSpans ?? []).flatMap((ss) =>
      (ss.spans ?? []).map((s): Span => {
        const attrs: Span['attrs'] = {};
        for (const [k, v] of Object.entries(resource)) setAttr(attrs, k, v);
        for (const [k, v] of Object.entries(jsonAttrs(s.attributes))) setAttr(attrs, k, v);
        const exception = jsonAttrs(s.events?.find((e) => e.name === 'exception')?.attributes)['exception.message'];
        const failed = s.status?.code === 2 || s.status?.code === 'STATUS_CODE_ERROR';
        return {
          traceId: String(s.traceId ?? ''),
          spanId: String(s.spanId ?? ''),
          parentId: String(s.parentSpanId ?? ''),
          name: String(s.name ?? ''),
          start: safeMicros(s.startTimeUnixNano),
          end: safeMicros(s.endTimeUnixNano),
          attrs,
          ...(failed && { error: String(s.status?.message || exception || attrs['error.type'] || 'error') }),
        };
      }),
    );
  });
  if (spans.length > MAX_SPANS) throw new Error('too many spans in one request');
  return spans;
}

const MAX_BODY = 10 * 1024 * 1024; // 10 MB

/**
 * OTLP/HTTP receiver (protobuf or JSON) on one more port; resolves with the port (0 = any free one). Metrics/logs are accepted and ignored.
 * `peer` answers other FlowLens windows (paths starting with /flowlens/).
 */
export function startRecording(
  port: number,
  host: string,
  hideSecrets: boolean,
  onChange: (spans: number, error?: string) => void,
  peer?: (url: string, body: string) => Promise<unknown>,
  tracePath = '/v1/traces',
  authToken = '',
) {
  return new Promise<number>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      // Block browser drive-by requests (random websites cannot fake or strip Origin / Sec-Fetch-Site).
      if (req.headers.origin || req.headers['sec-fetch-site']) return res.writeHead(403).end();
      if (authToken) {
        const sent = String(req.headers['x-flowlens-token'] ?? req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        if (!same(sent, authToken)) return res.writeHead(403).end();
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let aborted = false;
      req.on('data', (c: Buffer) => {
        if ((size += c.length) > MAX_BODY) {
          aborted = true;
          res.writeHead(413).end();
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', async () => {
        if (aborted) return;
        const json = !!req.headers['content-type']?.includes('json');
        if (req.url?.startsWith('/flowlens/')) {
          const answer = await peer?.(req.url, Buffer.concat(chunks).toString()).catch(() => undefined);
          return answer === undefined ? res.writeHead(404).end() : res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
        }
        const url = req.url ?? '';
        const okTrace = tracePath === '/v1/traces' ? url.startsWith('/v1/traces') : same(url, tracePath);
        if (tracePath !== '/v1/traces' && !okTrace) return res.writeHead(404).end();
        try {
          let body = Buffer.concat(chunks);
          if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body, { maxOutputLength: MAX_BODY });
          if (okTrace) {
            const spans = json ? decodeJson(body.toString()) : decodeProtobuf(body);
            for (const s of spans) {
              const span = hideSecrets ? redact(s) : s;
              if (!traces.has(s.traceId)) traces.set(s.traceId, []);
              const list = traces.get(s.traceId)!;
              // Same span from FlowLens's .NET hook and the app's own OpenTelemetry setup: keep one, with both attribute sets.
              const sameSpan = list.find((x) => x.spanId === s.spanId);
              if (sameSpan) {
                for (const [k, v] of Object.entries(span.attrs)) setAttr(sameSpan.attrs, k, v);
                sameSpan.error ??= span.error;
              } else if (list.length < MAX_SPANS) list.push(span); // one trace id can't grow memory forever
            }
            evict();
            onChange(spans.length);
          }
          res.writeHead(200, { 'content-type': json ? 'application/json' : 'application/x-protobuf' }).end(json ? '{}' : undefined);
        } catch (e) {
          onChange(0, redactText(String(e)));
          res.writeHead(400).end('invalid OTLP payload');
        }
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.once('error', reject);
    server.listen(port, host, () => {
      servers.push(server); // only once it really listens
      resolve((server.address() as { port: number }).port);
    });
  });
}

export const isRecording = () => servers.length > 0;

export function closePort(port: number) {
  const gone = servers.filter((s) => (s.address() as { port: number } | null)?.port === port);
  for (const s of gone) {
    s.closeAllConnections();
    s.close();
  }
  servers = servers.filter((s) => !gone.includes(s));
}

/** Stops every receiver port and forgets everything recorded (it may contain personal data). */
export function stopRecording() {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  servers = [];
  traces.clear();
}
