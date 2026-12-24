import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { resolveEntry, type EntryPoint } from './entrypoints';
import { clearRuns, saveRun } from './history';
import { log } from './log';
import { redactText, traces } from './otlp';
import { inMemoryTest, timings, traceFlow } from './recording';
import type { RunResult, SavedFlow, TestRequest, TokenState } from './types';
import { pullSpans } from './windows';

/** How a run talks to the editor: start recording, show the diagram, report the result and token in the Run bar. */
export type RunUi = {
  record: () => Promise<boolean>;
  show: (flow: SavedFlow, req: TestRequest) => void;
  result: (result: RunResult) => void;
  token: () => void;
};

let last: TestRequest | undefined;
const baselines = new Map<string, Map<string, number>>(); // endpoint → box name → avg ms of the previous run
const TOKEN = 'flowlens.token'; // OS keychain: { token, savedAt }
const KEY = 'flowlens.key'; // OS keychain: AES-256 key for SAVED
const SAVED = 'flowlens.requests'; // workspace storage, encrypted: endpoint label → last request + result
type Saved = Record<string, { request: TestRequest; result?: RunResult; savedAt: number }>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keepMs = () => Math.min(720, Math.max(1, Number(vscode.workspace.getConfiguration('flowlens').get('keepRequestsHours', 24)) || 24)) * 3_600_000;

async function cipherKey(ctx: vscode.ExtensionContext) {
  let key = await ctx.secrets.get(KEY);
  if (!key) await ctx.secrets.store(KEY, (key = randomBytes(32).toString('base64')));
  return Buffer.from(key, 'base64');
}

/** AES-256-GCM (iv 12 + tag 16 + ciphertext, base64) backed by a 256-bit key in the OS keychain. */
export async function seal(ctx: vscode.ExtensionContext, value: unknown) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', await cipherKey(ctx), iv);
  const data = Buffer.concat([c.update(JSON.stringify(value)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

export async function unseal<T>(ctx: vscode.ExtensionContext, raw: string): Promise<T> {
  const b = Buffer.from(raw, 'base64');
  const d = createDecipheriv('aes-256-gcm', await cipherKey(ctx), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
}

/** Saved requests are stored encrypted; entries older than keepRequestsHours are dropped. */
async function storeSaved(ctx: vscode.ExtensionContext, saved: Saved) {
  if (!Object.keys(saved).length) return ctx.workspaceState.update(SAVED, undefined);
  await ctx.workspaceState.update(SAVED, await seal(ctx, saved));
}

async function loadSaved(ctx: vscode.ExtensionContext): Promise<Saved> {
  const raw = ctx.workspaceState.get<string | Saved>(SAVED);
  let saved: Saved = typeof raw === 'object' ? raw : {}; // before 0.3.4 this was plain text: encrypted below
  if (typeof raw === 'string') {
    try {
      saved = await unseal<Saved>(ctx, raw);
    } catch {
      log.warn('saved test requests could not be decrypted (key gone or data changed) — dropped');
    }
  }
  const fresh = Object.fromEntries(Object.entries(saved).filter(([, s]) => Date.now() - (s.savedAt ?? Date.now()) < keepMs()));
  if (raw && (typeof raw === 'object' || Object.keys(fresh).length !== Object.keys(saved).length || !Object.keys(saved).length)) {
    await storeSaved(ctx, Object.fromEntries(Object.entries(fresh).map(([k, s]) => [k, { ...s, savedAt: s.savedAt ?? Date.now() }])));
  }
  return fresh;
}

async function getToken(ctx: vscode.ExtensionContext, origin?: string): Promise<string | undefined> {
  const raw = await ctx.secrets.get(TOKEN);
  if (!raw) return;
  if (!raw.startsWith('{')) return (await saveToken(ctx, raw, origin), raw); // before 0.3.4: its 24 h start now
  const { token, savedAt, origin: savedOrigin } = JSON.parse(raw);
  if (Date.now() - savedAt >= keepMs()) {
    await ctx.secrets.delete(TOKEN);
    return;
  }
  if (origin && !savedOrigin) await ctx.secrets.store(TOKEN, JSON.stringify({ token, savedAt, origin })); // unbound: bound to the first app it is sent to
  if (!origin || !savedOrigin || savedOrigin === origin) return token;
}

/** Endpoints run in the last keepRequestsHours, newest first. */
export const recentLabels = async (ctx: vscode.ExtensionContext) =>
  Object.entries(await loadSaved(ctx))
    .sort(([, a], [, b]) => b.savedAt - a.savedAt)
    .map(([label]) => label);

/** Drops saved requests and the token once they are older than keepRequestsHours (run on load and hourly). */
export const forgetExpired = async (ctx: vscode.ExtensionContext) => {
  await loadSaved(ctx);
  await getToken(ctx);
};

export async function forgetAll(ctx: vscode.ExtensionContext) {
  await ctx.workspaceState.update(SAVED, undefined);
  await ctx.workspaceState.update('flowlens.baseUrl', undefined);
  await ctx.secrets.delete(TOKEN);
  await ctx.secrets.delete(KEY);
  await clearRuns(ctx);
  traces.clear();
  last = undefined;
  baselines.clear();
}

const sample = (type: string): unknown =>
  /^(string|char)\??$/.test(type) ? ''
  : /^(int|long|short|byte|uint|ulong|decimal|double|float)\??$/.test(type) ? 0
  : /^bool\??$/.test(type) ? false
  : /^Guid\??$/.test(type) ? '00000000-0000-0000-0000-000000000000'
  : /^Date(Time|TimeOffset)\??$/.test(type) ? new Date().toISOString()
  : /\[\]\??$|^(I?List|IEnumerable|I?Collection|IReadOnly\w*|HashSet)</.test(type) ? []
  : null;

/** Example JSON for a C# action's body parameter, built from its record/class properties. */
async function exampleBody(entry: EntryPoint) {
  const node = await resolveEntry(entry);
  const params = node?.uri.endsWith('.cs') ? node.code.slice(0, node.code.indexOf(')') + 1) : '';
  const type = [...params.matchAll(/([A-Z]\w*)\??\s+\w+\s*[,)=]/g)]
    .map((m) => m[1])
    .find((t) => !/^I[A-Z]/.test(t) && !/^(CancellationToken|HttpContext|HttpRequest|ClaimsPrincipal|IFormFile|Guid|DateTime\w*|String)$/.test(t));
  if (!type) return '{}';
  const [sym] = ((await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', type)) ?? []).filter(
    (s) => s.name === type,
  );
  if (!sym) return '{}';
  const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(sym.location.uri));
  const fields: [string, string][] = [];
  // record TransferRequest(string From, string To, int Amount)
  const positional = text.match(new RegExp(`record\\s+(?:class\\s+|struct\\s+)?${type}\\s*\\(([^)]*)\\)`));
  for (const p of positional?.[1].split(',') ?? []) {
    const m = p.trim().match(/([\w<>?[\]]+)\s+(\w+)(?:\s*=.*)?$/);
    if (m) fields.push([m[1], m[2]]);
  }
  // class/record body: public string Name { get; set; }
  const decl = text.search(new RegExp(`\\b(?:class|record|struct)\\s+${type}\\b`));
  const open = text.indexOf('{', decl);
  const semi = text.indexOf(';', decl);
  if (open > 0 && (semi < 0 || open < semi)) {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === '{') depth++;
      if (text[i] === '}' && --depth === 0) {
        for (const m of text.slice(open, i).matchAll(/public\s+(?:required\s+)?([\w<>?,[\]]+)\s+(\w+)\s*\{\s*(?:get|init|set)/g)) fields.push([m[1], m[2]]);
        break;
      }
    }
  }
  return JSON.stringify(Object.fromEntries(fields.map(([t, n]) => [n[0].toLowerCase() + n.slice(1), sample(t)])));
}

async function guessBaseUrl() {
  for (const f of await vscode.workspace.findFiles('**/Properties/launchSettings.json', '**/{bin,obj,node_modules}/**', 5)) {
    const urls = new TextDecoder().decode(await vscode.workspace.fs.readFile(f)).match(/"applicationUrl"\s*:\s*"([^"]+)"/)?.[1].split(';') ?? [];
    const url = urls.find((u) => u.startsWith('http:')) ?? urls[0];
    if (url) return url;
  }
  return 'http://localhost:5000';
}

export const isHttp = (e: EntryPoint) => /^(GET|POST|PUT|DELETE|PATCH) \//.test(e.label);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', 'host.docker.internal']);
const ALLOWED_VERBS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const MAX_RES_BYTES = 2 * 1024 * 1024;
const parseLocal = (raw: string) => {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && LOCAL_HOSTS.has(u.hostname.toLowerCase()) ? u : undefined;
  } catch {
    return undefined;
  }
};
const authRoute = /(^|\/)(auth|login|sign[-_]?in|token|session|register|refresh)(\/|\?|$)/i;

/** Run bar for a diagram that starts at an HTTP endpoint: what was sent last time (and its answer), else defaults (route values = 1, example body). */
export async function targetFor(ctx: vscode.ExtensionContext, entry: EntryPoint): Promise<{ request: TestRequest; result?: RunResult } | undefined> {
  if (!isHttp(entry)) return;
  const saved = (await loadSaved(ctx))[entry.label];
  if (saved) return { request: saved.request, result: saved.result };
  const [verb, route] = entry.label.split(' ');
  const base: string = ctx.workspaceState.get('flowlens.baseUrl') ?? (await guessBaseUrl());
  const body = /^(POST|PUT|PATCH)$/.test(verb) ? await exampleBody(entry) : '';
  return { request: { label: entry.label, verb, url: base.replace(/\/$/, '') + route.replace(/\{[^}]+\}|:\w+/g, '1'), body, times: 1 } };
}

/** Shortened token and its expiry (read from the JWT itself, if it is one). */
export function describeToken(token: string | undefined): TokenState {
  if (!token) return {};
  let exp: number | undefined;
  try {
    exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp * 1000 || undefined;
  } catch {} // not a JWT: no expiry to show
  return { preview: token.length > 16 ? `${token.slice(0, 6)}…${token.slice(-4)}` : '•'.repeat(token.length), exp };
}

export const tokenState = async (ctx: vscode.ExtensionContext, full = false) => {
  const token = await getToken(ctx);
  return { ...describeToken(token), full: full ? token : undefined };
};

export const saveToken = async (ctx: vscode.ExtensionContext, token: string, origin?: string) => {
  token = token.trim().replace(/^Bearer\s+/i, '');
  const bound = origin ?? ctx.workspaceState.get<string>('flowlens.baseUrl');
  await (token ? ctx.secrets.store(TOKEN, JSON.stringify({ token, savedAt: Date.now(), ...(bound && { origin: bound }) })) : ctx.secrets.delete(TOKEN));
};

/** Sends the last test request again and shows what got faster or slower. */
export async function replay(ctx: vscode.ExtensionContext, ui: RunUi) {
  if (!last) {
    vscode.window.showInformationMessage('FlowLens: send a test request first ("FlowLens: Send Test Request").');
    return;
  }
  await run(ctx, last, ui);
}

const failed = (summary: string): RunResult => ({ summary, ok: false, body: '', headers: '', sent: '', recorded: false });

/** Sends the request `times` times with its own trace ids, waits for the recordings, opens the averaged flow. */
export async function run(ctx: vscode.ExtensionContext, req: TestRequest, ui: RunUi) {
  if (vscode.workspace.isTrusted === false) return ui.result(failed('FlowLens will not send requests in an untrusted folder.'));
  const parsed = parseLocal(req.url);
  if (!parsed) return ui.result(failed('FlowLens only sends test requests to your own machine (localhost).'));
  const verb = String(req.verb ?? 'GET').toUpperCase();
  if (!ALLOWED_VERBS.has(verb)) return ui.result(failed(`Unsupported HTTP verb "${req.verb}".`));
  const times = Math.min(50, Math.max(1, Math.trunc(Number(req.times) || 1)));
  req = { ...req, verb, times };
  const origin = parsed.origin;
  const logged = redactText(req.url.replace(/([?&][^=&#]+)=[^&#]*/g, '$1=?')); // the log is written to disk
  ctx.workspaceState.update('flowlens.baseUrl', origin);
  last = req;
  if (!(await ui.record())) return ui.result(failed('Recording could not start — see Output → FlowLens.'));
  const ids: string[] = [];
  const statuses = new Map<number, number>();
  let token = await getToken(ctx, origin);
  const withToken = describeToken(token).preview;
  let error = '';
  let took = 0;
  let body = '';
  let headers = '';
  let grabbed = false;

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `FlowLens: ${req.verb} ${logged}`, cancellable: true },
    async (progress, cancel) => {
      for (let i = 0; i < req.times && !cancel.isCancellationRequested; i++) {
        // Our own trace id, so we know exactly which recording belongs to which call.
        const traceId = randomBytes(16).toString('hex');
        const sent: Record<string, string> = { traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01`, 'content-type': 'application/json' };
        if (token) sent.authorization = `Bearer ${token}`;
        const t = Date.now();
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 30_000);
        const onCancel = cancel.onCancellationRequested?.(() => ac.abort());
        try {
          const res = await fetch(req.url, { method: req.verb, headers: sent, body: req.body || undefined, redirect: 'manual', signal: ac.signal });
          let text = '';
          if (res.body) {
            const reader = res.body.getReader();
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const take = Math.min(value.length, MAX_RES_BYTES - bytes);
              if (take > 0) chunks.push(value.subarray(0, take));
              if ((bytes += value.length) >= MAX_RES_BYTES) {
                await reader.cancel().catch(() => {});
                break;
              }
            }
            text = Buffer.concat(chunks).toString('utf8');
          } else {
            text = (await res.text()).slice(0, MAX_RES_BYTES);
          }
          try {
            body = JSON.stringify(JSON.parse(text), null, 2).slice(0, 20000);
          } catch {
            body = text.slice(0, 20000);
          }
          headers = [`${res.status} ${res.statusText}`, ...[...res.headers].map(([k, v]) => `${k}: ${v}`)].join('\n');
          // A login/auth endpoint answered with a JWT: keep it for this origin's endpoints only.
          const jwt = res.ok && authRoute.test(parsed.pathname) ? text.match(/"(?:access_?token|id_?token|token|jwt)"\s*:\s*"([\w-]+\.[\w-]+\.[\w-]+)"/i)?.[1] : undefined;
          if (jwt && jwt !== token) {
            token = jwt;
            grabbed = true;
            await saveToken(ctx, jwt, origin);
          }
          took += Date.now() - t;
          statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
          ids.push(traceId);
        } catch (e) {
          error = String((e as { cause?: unknown }).cause ?? e);
          break;
        } finally {
          clearTimeout(timer);
          onCancel?.dispose();
        }
        progress.report({ increment: 100 / req.times, message: `${i + 1}/${req.times}` });
      }
    },
  );

  if (grabbed) ui.token();
  if (error) {
    const safeErr = redactText(error);
    log.error(`test request ${req.verb} ${logged} failed: ${safeErr}`);
    ui.result(failed(`Couldn't reach ${origin} — is the app running? (${safeErr})`));
    const choice = await vscode.window.showErrorMessage(
      `FlowLens: couldn't reach ${logged} (${safeErr}). Is the app running${req.url.startsWith('https') ? ' (try its http:// address)' : ''}? .NET apps can also run in memory, no server or login needed.`,
      'Copy .NET in-memory test',
    );
    if (choice) {
      await vscode.env.clipboard.writeText(inMemoryTest(req.verb, parsed.pathname + parsed.search, req.body));
      vscode.window.showInformationMessage('FlowLens: test copied — see the comments at the top for the 3 setup commands.');
    }
    return;
  }

  // Exporters send in batches (≈5 s); wait for every call's recording.
  for (let waited = 0; waited < 15000 && ids.some((id) => !traces.has(id)); waited += 500) {
    await sleep(500);
    if (waited >= 2000) await pullSpans(ids.filter((id) => !traces.has(id))); // the app may have been started in another window
  }
  await sleep(1000); // late child spans
  await pullSpans(ids); // parts from other services, recorded in their own windows
  const runs = ids.filter((id) => traces.has(id)).map((id) => traces.get(id)!);
  const before = baselines.get(req.label);
  const needsToken = statuses.has(401) || statuses.has(403);
  const result: RunResult = {
    summary: [
      `${[...statuses].map(([s, n]) => `${n}× ${s}`).join(', ')} · avg ${(took / Math.max(1, ids.length)).toFixed(0)} ms`,
      withToken ? 'with token' : 'without token',
      grabbed && '🔑 login token saved',
      runs.length && before && '(+/−) = vs last run',
    ]
      .filter(Boolean)
      .join(' · '),
    ok: [...statuses.keys()].every((s) => s < 400),
    body,
    headers,
    sent: `${req.verb} ${req.url}\n${withToken ? `authorization: Bearer ${withToken}\n` : ''}${req.body ? `\n${req.body}` : ''}`,
    recorded: runs.length > 0,
    needsToken,
  };
  log.info(`test request ${req.verb} ${logged}: ${result.summary}, ${runs.length} recorded`);
  await storeSaved(ctx, { ...(await loadSaved(ctx)), [req.label]: { request: req, result, savedAt: Date.now() } });
  if (runs.length) {
    const flow = await traceFlow(runs, before);
    baselines.set(req.label, timings(flow));
    ui.show(flow, req);
    await saveRun(ctx, req.label, runs, result.ok).catch((e) => log.warn(`saving the run to history failed: ${e}`));
  }
  ui.result(result);
}
