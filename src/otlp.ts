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
  return server && !/(^|\/)(health\w*|healthz|ready|readiness|live|liveness|ping|metrics)(\/|$)/i.test(path);
}

const secretKey = /pass(word|wd)?|secret|token|authorization|cookie|api[-_.]?key|credential|session|email|phone|^(enduser|user)\./i;
// Emails and long numbers (phone, card, account) inside URL paths and span names.
const personal = (v: string) => v.replace(/[^\s/?&=@]+@[^\s/?&=]+\.\w+/g, '{email}').replace(/\b\d{6,}\b/g, '{n}');

/** Hides likely secrets/personal data: sensitive attributes, SQL literals, query-string values, emails/long numbers in paths. */
export function redact(s: Span): Span {
  const attrs: Span['attrs'] = {};
  for (const [k, v] of Object.entries(s.attrs)) {
    if (secretKey.test(k)) attrs[k] = '[redacted]';
    else if (typeof v !== 'string') attrs[k] = v;
    else if (/^db\.(statement|query\.text)$/.test(k)) attrs[k] = v.replace(/'(?:[^']|'')*'/g, "'?'").replace(/\b\d{4,}\b/g, '?');
    else if (/^(url\.(full|query|path)|http\.(url|target))$/.test(k)) attrs[k] = personal(v.replace(/([?&][^=&#]+)=[^&#]*/g, '$1=?'));
    else attrs[k] = v;
  }
  return { ...s, name: personal(s.name), attrs, ...(s.error && { error: personal(s.error) }) };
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

/** Minimal protobuf reader: enough to walk OTLP ExportTraceServiceRequest. */
function fields(b: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = () => {
    let n = 0;
    let mul = 1;
    let byte: number;
    do {
      byte = b[i++];
      n += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return n;
  };
  while (i < b.length) {
    const tag = varint();
    const wire = tag & 7;
    const f: Field = { no: Math.floor(tag / 8), n: 0, bytes: new Uint8Array() };
    if (wire === 0) f.n = varint();
    else if (wire === 1 || wire === 5 || wire === 2) {
      const len = wire === 1 ? 8 : wire === 5 ? 4 : varint();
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

function keyValue(b: Uint8Array): [string, string | number | boolean] {
  let key = '';
  let value: string | number | boolean = '';
  for (const f of fields(b)) {
    if (f.no === 1) key = str(f.bytes);
    if (f.no === 2)
      for (const v of fields(f.bytes)) {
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
  for (const rs of fields(body)) {
    if (rs.no !== 1) continue;
    const resource: Span['attrs'] = {};
    for (const f of fields(rs.bytes)) {
      if (f.no === 1) for (const a of fields(f.bytes)) if (a.no === 1) Object.assign(resource, Object.fromEntries([keyValue(a.bytes)]));
      if (f.no !== 2) continue;
      for (const sp of fields(f.bytes)) {
        if (sp.no !== 2) continue;
        const s: Span = { traceId: '', spanId: '', parentId: '', name: '', start: 0, end: 0, attrs: { ...resource } };
        let exception: string | undefined;
        let failed = false;
        let message = '';
        for (const p of fields(sp.bytes)) {
          if (p.no === 1) s.traceId = hex(p.bytes);
          if (p.no === 2) s.spanId = hex(p.bytes);
          if (p.no === 4) s.parentId = hex(p.bytes);
          if (p.no === 5) s.name = str(p.bytes);
          if (p.no === 7) s.start = micros(p.bytes);
          if (p.no === 8) s.end = micros(p.bytes);
          if (p.no === 9) Object.assign(s.attrs, Object.fromEntries([keyValue(p.bytes)]));
          if (p.no === 11) {
            // Event "exception" → exception.message
            const ev = fields(p.bytes);
            if (ev.some((f) => f.no === 2 && str(f.bytes) === 'exception'))
              for (const a of ev) if (a.no === 3) exception ??= keyValue(a.bytes)[0] === 'exception.message' ? String(keyValue(a.bytes)[1]) : undefined;
          }
          if (p.no === 15) {
            const st = fields(p.bytes);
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

const jsonAttrs = (kvs: JsonKV[] = []) =>
  Object.fromEntries(kvs.map(({ key, value: v }) => [key, v.stringValue ?? v.boolValue ?? Number(v.intValue ?? v.doubleValue ?? 0)]));

export function decodeJson(text: string): Span[] {
  return ((JSON.parse(text) as JsonRequest).resourceSpans ?? []).flatMap((rs) => {
    const resource = jsonAttrs(rs.resource?.attributes);
    return (rs.scopeSpans ?? []).flatMap((ss) =>
      (ss.spans ?? []).map((s): Span => {
        const attrs = { ...resource, ...jsonAttrs(s.attributes) };
        const exception = jsonAttrs(s.events?.find((e) => e.name === 'exception')?.attributes)['exception.message'];
        const failed = s.status?.code === 2 || s.status?.code === 'STATUS_CODE_ERROR';
        return {
          traceId: s.traceId,
          spanId: s.spanId,
          parentId: s.parentSpanId ?? '',
          name: s.name,
          start: Number(BigInt(s.startTimeUnixNano) / 1000n),
          end: Number(BigInt(s.endTimeUnixNano) / 1000n),
          attrs,
          ...(failed && { error: String(s.status?.message || exception || attrs['error.type'] || 'error') }),
        };
      }),
    );
  });
}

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
) {
  return new Promise<number>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const json = !!req.headers['content-type']?.includes('json');
        if (req.url?.startsWith('/flowlens/')) {
          const answer = await peer?.(req.url, Buffer.concat(chunks).toString()).catch(() => undefined);
          return answer === undefined ? res.writeHead(404).end() : res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
        }
        try {
          let body = Buffer.concat(chunks);
          if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
          if (req.url?.startsWith('/v1/traces')) {
            const spans = json ? decodeJson(body.toString()) : decodeProtobuf(body);
            for (const s of spans) {
              const span = hideSecrets ? redact(s) : s;
              if (!traces.has(s.traceId)) traces.set(s.traceId, []);
              const list = traces.get(s.traceId)!;
              // Same span from FlowLens's .NET hook and the app's own OpenTelemetry setup: keep one, with both attribute sets.
              const same = list.find((x) => x.spanId === s.spanId);
              if (same) {
                Object.assign(same.attrs, span.attrs);
                same.error ??= span.error;
              } else list.push(span);
            }
            evict();
            onChange(spans.length);
          }
          res.writeHead(200, { 'content-type': json ? 'application/json' : 'application/x-protobuf' }).end(json ? '{}' : undefined);
        } catch (e) {
          onChange(0, String(e));
          res.writeHead(400).end(String(e));
        }
      });
    });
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
  for (const s of gone) s.close();
  servers = servers.filter((s) => !gone.includes(s));
}

/** Stops every receiver port and forgets everything recorded (it may contain personal data). */
export function stopRecording() {
  for (const s of servers) s.close();
  servers = [];
  traces.clear();
}
