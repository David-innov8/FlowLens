import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { resolveEntry, type EntryPoint } from './entrypoints';
import { clearRuns, saveRun } from './history';
import { log } from './log';
import { redactText, traces } from './otlp';
import { attachState, inMemoryTest, timings, traceFlow } from './recording';
import type { RecState, RunResult, SavedFlow, TestPlan, TestRequest, TokenState } from './types';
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
const PLAN = 'flowlens.plan'; // workspace storage, encrypted: the agent's TestPlan
const SAVED = 'flowlens.requests'; // workspace storage, encrypted: endpoint label → last request + result
type Saved = Record<string, { request: TestRequest; result?: RunResult; savedAt: number }>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const keepMs = () => Math.min(720, Math.max(1, Number(vscode.workspace.getConfiguration('flowlens').get('keepRequestsHours', 24)) || 24)) * 3_600_000;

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

type Auth = { token?: string; cookie?: string; savedAt: number; origin?: string };

async function readAuth(ctx: vscode.ExtensionContext): Promise<Auth | undefined> {
  const raw = await ctx.secrets.get(TOKEN);
  if (!raw) return;
  if (!raw.startsWith('{')) return { token: raw, savedAt: Date.now() }; // before 0.3.4: its 24 h start now
  return JSON.parse(raw) as Auth;
}

async function getAuth(ctx: vscode.ExtensionContext, origin?: string): Promise<Auth | undefined> {
  const auth = await readAuth(ctx);
  if (!auth) return;
  if (Date.now() - auth.savedAt >= keepMs()) {
    await ctx.secrets.delete(TOKEN);
    return;
  }
  if (origin && !auth.origin) {
    auth.origin = origin;
    await ctx.secrets.store(TOKEN, JSON.stringify(auth));
  }
  if (!origin || !auth.origin || auth.origin === origin) return auth;
}

async function getToken(ctx: vscode.ExtensionContext, origin?: string): Promise<string | undefined> {
  return (await getAuth(ctx, origin))?.token;
}

/** Endpoints run in the last keepRequestsHours, newest first. */
export const recentLabels = async (ctx: vscode.ExtensionContext) =>
  Object.entries(await loadSaved(ctx))
    .sort(([, a], [, b]) => b.savedAt - a.savedAt)
    .map(([label]) => label);

/** Drops saved requests and the token once they are older than keepRequestsHours (run on load and hourly). */
export const forgetExpired = async (ctx: vscode.ExtensionContext) => {
  await loadSaved(ctx);
  await loadPlan(ctx);
  await getToken(ctx);
};

/** The agent's saved test plan: exact for keepRequestsHours, then with secrets removed for 30 days. */
export async function loadPlan(ctx: vscode.ExtensionContext): Promise<TestPlan> {
  const empty = { steps: [], runs: [], savedAt: 0 };
  const raw = ctx.workspaceState.get<string>(PLAN);
  if (!raw || vscode.workspace.isTrusted === false) return empty;
  const plan = await unseal<TestPlan>(ctx, raw).catch(() => undefined);
  const age = plan ? Date.now() - plan.savedAt : Infinity;
  if (!plan || age > 30 * 86_400_000) {
    await ctx.workspaceState.update(PLAN, undefined);
    return empty;
  }
  if (age < keepMs()) return plan;
  const scrub = <T extends { body: string }>(x: T, url = ''): T => {
    const body = redactText(x.body);
    return { ...x, body: body === x.body && redactText(url) === url ? body : '[redacted]' };
  };
  const clean: TestPlan = {
    ...plan,
    steps: plan.steps.map((s) => {
      const c = scrub(s, s.path);
      return c.body === '[redacted]' ? { ...c, body: '', needs: 'login details or other hidden values' } : c;
    }),
    runs: plan.runs.map((r) => scrub(r, r.url)).filter((r) => r.body !== '[redacted]'),
  };
  if (JSON.stringify(clean) !== JSON.stringify(plan)) await ctx.workspaceState.update(PLAN, await seal(ctx, clean));
  return clean;
}

let planQueue: Promise<unknown> = Promise.resolve();
/** Changes the saved plan one edit at a time, so parallel agent runs are all kept. */
export function updatePlan(ctx: vscode.ExtensionContext, change: (p: TestPlan) => TestPlan) {
  const next = planQueue.then(async () => {
    const plan = { ...change(await loadPlan(ctx)), savedAt: Date.now() };
    await ctx.workspaceState.update(PLAN, await seal(ctx, plan));
    return plan;
  });
  planQueue = next.catch(() => {});
  return next;
}

export async function forgetAll(ctx: vscode.ExtensionContext) {
  await ctx.workspaceState.update(SAVED, undefined);
  await ctx.workspaceState.update(PLAN, undefined);
  await ctx.workspaceState.update('flowlens.baseUrl', undefined);
  await ctx.secrets.delete(TOKEN);
  await ctx.secrets.delete(KEY);
  await clearRuns(ctx);
  traces.clear();
  last = undefined;
  baselines.clear();
}

const sample = (type: string, name = ''): unknown =>
  /email/i.test(name) ? 'dev@example.com'
  : /pass(word)?/i.test(name) ? 'Password1!'
  : /user(name)?|login/i.test(name) ? 'dev'
  : /^(string|char)\??$/.test(type) ? 'text'
  : /^(int|long|short|byte|uint|ulong|decimal|double|float)\??$/.test(type) ? 1
  : /^bool\??$/.test(type) ? false
  : /^Guid\??$/.test(type) ? '00000000-0000-0000-0000-000000000000'
  : /^Date(Time|TimeOffset)\??$/.test(type) ? new Date().toISOString()
  : /\[\]\??$|^(I?List|IEnumerable|I?Collection|IReadOnly\w*|HashSet)</.test(type) ? []
  : null;

const jsonName = (chunk: string, fallback: string) => chunk.match(/JsonPropertyName\(\s*"([^"]+)"/)?.[1] ?? fallback[0].toLowerCase() + fallback.slice(1);

async function typeSource(type: string) {
  const [sym] = ((await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', type)) ?? []).filter((s) => s.name === type);
  return sym ? new TextDecoder().decode(await vscode.workspace.fs.readFile(sym.location.uri)) : '';
}

async function shapeOf(type: string, depth: number): Promise<unknown> {
  const simple = sample(type);
  if (simple !== null || depth > 2) return simple;
  const text = await typeSource(type);
  if (!text) return {};
  if (new RegExp(`enum\\s+${type}\\b`).test(text)) return 0;
  const fields: [string, string, string][] = [];
  const positional = text.match(new RegExp(`record\\s+(?:class\\s+|struct\\s+)?${type}\\s*\\(([^)]*)\\)`));
  for (const p of positional?.[1].split(',') ?? []) {
    const m = p.trim().match(/([\w<>?[\]]+)\s+(\w+)(?:\s*=.*)?$/);
    if (m) fields.push([m[1], m[2], jsonName(p, m[2])]);
  }
  const decl = text.search(new RegExp(`\\b(?:class|record|struct)\\s+${type}\\b`));
  const open = text.indexOf('{', decl);
  const semi = text.indexOf(';', decl);
  if (open > 0 && (semi < 0 || open < semi)) {
    let d = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === '{') d++;
      if (text[i] === '}' && --d === 0) {
        for (const m of text.slice(open, i).matchAll(/(?:\[[^\]]*JsonPropertyName\(\s*"([^"]+)"\)[^\]]*\]\s*)?public\s+(?:required\s+)?([\w<>?,[\]]+)\s+(\w+)\s*\{\s*(?:get|init|set)/g))
          fields.push([m[2], m[3], m[1] ?? m[3][0].toLowerCase() + m[3].slice(1)]);
        break;
      }
    }
  }
  const out: Record<string, unknown> = {};
  for (const [t, n, key] of fields) {
    const v = sample(t, n);
    out[key] = v !== null ? v : await shapeOf(t.replace(/\?$/, ''), depth + 1);
  }
  return out;
}

/** Example JSON for a C# action's body parameter, built from its record/class properties. */
export async function exampleBody(entry: EntryPoint) {
  const node = await resolveEntry(entry);
  const src = node?.code ?? '';
  const params = node?.uri.endsWith('.cs') ? src.slice(0, src.indexOf(')') + 1) : '';
  const type = [...params.matchAll(/(?:\[(?![^\]]*(?:FromQuery|FromRoute|FromHeader|FromServices))[^\]]*\]\s*)*([A-Z]\w*)\??\s+\w+\s*[,)=]/g)]
    .filter((m) => !/\[(?:FromQuery|FromRoute|FromHeader|FromServices)/.test(m[0]))
    .map((m) => m[1])
    .find((t) => !/^I[A-Z]/.test(t) && !/^(CancellationToken|HttpContext|HttpRequest|HttpResponse|ClaimsPrincipal|IFormFile|Guid|DateTime\w*|String)$/.test(t));
  if (!type) return '{}';
  return JSON.stringify(await shapeOf(type, 0));
}

const pickUrl = (raw: string) => {
  const urls = raw.split(';').map((u) => u.trim()).filter(Boolean);
  return urls.find((u) => u.startsWith('http:')) ?? urls[0];
};

export async function guessBaseUrl(entry?: EntryPoint) {
  const files = await vscode.workspace.findFiles('**/Properties/launchSettings.json', '**/{bin,obj,node_modules}/**', 20);
  const here = entry?.uri?.fsPath ? dirname(entry.uri.fsPath) : '';
  const ordered = [...files].sort((a, b) => Number(here.startsWith(dirname(dirname(b.fsPath)))) - Number(here.startsWith(dirname(dirname(a.fsPath)))));
  for (const f of ordered) {
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(f)).replace(/^\s*\/\/.*$/gm, '');
    try {
      const json = JSON.parse(text) as { profiles?: Record<string, { commandName?: string; applicationUrl?: string; environmentVariables?: Record<string, string> }>; iisSettings?: { iisExpress?: { applicationUrl?: string; sslPort?: number } } };
      const profiles = Object.values(json.profiles ?? {});
      const proj = profiles.find((p) => p.commandName === 'Project') ?? profiles[0];
      const url = pickUrl(proj?.applicationUrl ?? proj?.environmentVariables?.ASPNETCORE_URLS ?? json.iisSettings?.iisExpress?.applicationUrl ?? '');
      if (url) return url.replace(/\/$/, '');
      if (json.iisSettings?.iisExpress?.sslPort) return `https://localhost:${json.iisSettings.iisExpress.sslPort}`;
    } catch {
      const url = pickUrl(text.match(/"applicationUrl"\s*:\s*"([^"]+)"/)?.[1] ?? '');
      if (url) return url.replace(/\/$/, '');
    }
  }
  for (const f of await vscode.workspace.findFiles('**/.vscode/launch.json', '**/node_modules/**', 5)) {
    const url = pickUrl(new TextDecoder().decode(await vscode.workspace.fs.readFile(f)).match(/ASPNETCORE_URLS"\s*:\s*"([^"]+)"/)?.[1] ?? '');
    if (url) return url.replace(/\/$/, '');
  }
  return 'http://localhost:5000';
}

/** Where the app runs: its launch settings, else the last address used. */
export async function appUrl(ctx: vscode.ExtensionContext, entry?: EntryPoint) {
  const guessed = await guessBaseUrl(entry);
  return guessed !== 'http://localhost:5000' ? guessed : (ctx.workspaceState.get<string>('flowlens.baseUrl') ?? guessed);
}

export const isHttp = (e: EntryPoint) => /^(GET|POST|PUT|DELETE|PATCH|HEAD) \//.test(e.label);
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
const authRoute = /(^|\/)(auth|login|sign[-_]?in|token|session|register|refresh|connect\/token|identity|account\/login)(\/|\?|$)/i;

/** Run bar for a diagram that starts at an HTTP endpoint: what was sent last time (and its answer), else defaults (route values = 1, example body). */
export async function targetFor(ctx: vscode.ExtensionContext, entry: EntryPoint): Promise<{ request: TestRequest; result?: RunResult } | undefined> {
  if (!isHttp(entry)) return;
  const saved = (await loadSaved(ctx))[entry.label];
  if (saved) return { request: saved.request, result: saved.result };
  const [verb, route] = entry.label.split(' ');
  const base = await appUrl(ctx, entry);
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

export const tokenState = async (ctx: vscode.ExtensionContext, full = false): Promise<TokenState> => {
  const auth = await getAuth(ctx);
  const token = auth?.token;
  if (!token && auth?.cookie) return { preview: 'cookie', full: full ? auth.cookie : undefined };
  return { ...describeToken(token), full: full ? token : undefined };
};

export const saveToken = async (ctx: vscode.ExtensionContext, token: string, origin?: string) => {
  token = token.trim().replace(/^Bearer\s+/i, '');
  const prev = (await readAuth(ctx)) ?? { savedAt: Date.now() };
  const bound = origin ?? prev.origin ?? ctx.workspaceState.get<string>('flowlens.baseUrl');
  await (token || prev.cookie
    ? ctx.secrets.store(TOKEN, JSON.stringify({ ...prev, token: token || undefined, savedAt: Date.now(), ...(bound && { origin: bound }) }))
    : ctx.secrets.delete(TOKEN));
};

const saveCookie = async (ctx: vscode.ExtensionContext, cookie: string, origin: string) => {
  const prev = (await readAuth(ctx)) ?? { savedAt: Date.now() };
  await ctx.secrets.store(TOKEN, JSON.stringify({ ...prev, cookie, savedAt: Date.now(), origin }));
};

export const findJwt = (text: string) => text.match(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/)?.[0];

export function createdHint(statusLine: string, headers: string, body: string) {
  if (!/^20[01]/.test(statusLine)) return;
  const loc = headers.match(/^location:\s*(\S+)/im)?.[1];
  if (loc) return redactText(loc.replace(/([?&][^=&#]+)=[^&#]*/g, '$1=?'));
  const id = body.match(/"(?:id|Id)"\s*:\s*"?([\w-]+)"?/)?.[1];
  if (id) return id;
}

async function appFetch(url: string, init: RequestInit) {
  if (!url.startsWith('https:')) return fetch(url, init);
  const u = new URL(url);
  const { request } = await import('node:https');
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: init.method, headers: init.headers as Record<string, string>, rejectUnauthorized: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, statusText: res.statusMessage, headers: res.headers as Record<string, string> })));
      },
    );
    req.on('error', reject);
    init.signal?.addEventListener('abort', () => req.destroy());
    if (typeof init.body === 'string') req.write(init.body);
    req.end();
  });
}

/** Sends the last test request again and shows what got faster or slower. */
export async function replay(ctx: vscode.ExtensionContext, ui: RunUi) {
  if (!last) {
    vscode.window.showInformationMessage('FlowLens: send a test request first ("FlowLens: Send Test Request").');
    return;
  }
  await run(ctx, last, ui);
}

const failed = (summary: string): RunResult => ({ summary, ok: false, body: '', headers: '', sent: '', recorded: false });

/** Whether the app really sends recordings to FlowLens. */
export const rec = { state: 'checking' as RecState, url: '', changed: () => {} };
let recAt = 0;
const setRec = (state: RecState, url: string) => {
  recAt = Date.now();
  if (rec.state === state && rec.url === url) return state;
  Object.assign(rec, { state, url });
  rec.changed();
  return state;
};

/** One harmless GET to the app, with no login attached. False when nothing answers. */
async function ping(origin: string, headers: Record<string, string> = {}) {
  if (vscode.workspace.isTrusted === false || !parseLocal(origin)) return false;
  const get = (o: string) => appFetch(`${o}/flowlens-check`, { headers, redirect: 'manual', signal: AbortSignal.timeout(4000) });
  try {
    const res = await get(origin).catch((e) => (origin.startsWith('https:') ? get(origin.replace('https:', 'http:')) : Promise.reject(e)));
    await res.body?.cancel().catch(() => {});
    return true;
  } catch (e) {
    return (e as Error).name === 'TimeoutError';
  }
}

let checking: Promise<RecState> | undefined;
/** Sends a traced request and waits for its recording (OpenTelemetry exporters batch up to 5 s). */
export function checkRecording(url: string, ui: RunUi, wait = 6000): Promise<RecState> {
  const origin = parseLocal(url)?.origin ?? url;
  return (checking ??= (async () => {
    setRec('checking', origin);
    const traceId = randomBytes(16).toString('hex');
    const listening = await ui.record();
    if (!(await ping(origin, { traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01` }))) return setRec('down', origin);
    for (let waited = 0; listening && waited < wait && !traces.has(traceId); waited += 200) {
      await sleep(200);
      if (waited % 1000 === 800) await pullSpans([traceId]);
    }
    return setRec(traces.delete(traceId) ? 'on' : 'off', origin);
  })().finally(() => (checking = undefined)));
}

let skipCheck = false; // user chose to test without recording this session
export const skippedCheck = () => skipCheck;
let asking: Promise<boolean> | undefined;
/** Before an agent spends tokens: make sure recordings arrive, or let the user fix it or go on anyway. */
export function ensureRecording(url: string, ui: RunUi, again = false): Promise<boolean> {
  if (again) skipCheck = false;
  if (skipCheck || (!again && rec.state === 'on' && rec.url === parseLocal(url)?.origin && Date.now() - recAt < 60_000)) return Promise.resolve(true);
  return (asking ??= (async () => {
    for (;;) {
      const state = await checkRecording(url, ui);
      if (state === 'on') return true;
      const fix = state === 'down' || attachState.on ? 'Open terminal' : 'Copy setup';
      const pick = await vscode.window.showWarningMessage(
        state === 'down' ? `FlowLens can't reach your app at ${rec.url}.` : `FlowLens isn't receiving recordings from ${rec.url}.`,
        {
          modal: true,
          detail:
            state === 'down'
              ? 'Start your app, then check again.'
              : `Tests would run, but you couldn't replay them or see where time goes. ${attachState.on ? 'Stop your app and start it again in a new terminal here (or press F5).' : 'Add the one-time recording setup to your app.'}`,
        },
        fix,
        'Check again',
        'Continue without recording',
      );
      if (pick === 'Check again') continue;
      if (pick === 'Continue without recording') return (skipCheck = true);
      if (pick) await vscode.commands.executeCommand(pick === 'Open terminal' ? 'workbench.action.terminal.new' : 'flowlens.copySetup');
      return false;
    }
  })().finally(() => (asking = undefined)));
}

/** Sends the request `times` times with its own trace ids, waits for the recordings, opens the averaged flow. Every run lands in History. */
export async function run(ctx: vscode.ExtensionContext, req: TestRequest, ui: RunUi, agent = false) {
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
  const auth = await getAuth(ctx, origin);
  let token = auth?.token;
  let cookie = auth?.cookie;
  const withToken = describeToken(token).preview || (cookie ? 'cookie' : undefined);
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
        if (cookie) sent.cookie = cookie;
        const t = Date.now();
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 30_000);
        const onCancel = cancel.onCancellationRequested?.(() => ac.abort());
        try {
          let res: Response;
          try {
            res = await appFetch(req.url, { method: req.verb, headers: sent, body: req.body || undefined, redirect: 'manual', signal: ac.signal });
          } catch (httpsErr) {
            if (!req.url.startsWith('https:')) throw httpsErr;
            const httpUrl = req.url.replace(/^https:/, 'http:');
            res = await fetch(httpUrl, { method: req.verb, headers: sent, body: req.body || undefined, redirect: 'manual', signal: ac.signal });
            req = { ...req, url: httpUrl };
          }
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
          // A login/auth endpoint answered with a JWT or cookie: keep it for this origin's endpoints only.
          if (res.ok && authRoute.test(parsed.pathname)) {
            const jwt = findJwt(text);
            if (jwt && jwt !== token) {
              token = jwt;
              grabbed = true;
              await saveToken(ctx, jwt, origin);
            }
            const jar = (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? '']).map((c) => c.split(';')[0]).filter(Boolean).join('; ');
            if (jar) {
              cookie = jar;
              grabbed = true;
              await saveCookie(ctx, jar, origin);
            }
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
    setRec('down', origin);
    const safeErr = redactText(error);
    log.error(`test request ${req.verb} ${logged} failed: ${safeErr}`);
    const unreachable = failed(`Couldn't reach ${origin} — is the app running? (${safeErr})`);
    ui.result(unreachable);
    await saveRun(ctx, req, [], unreachable, 0, agent).catch((e) => log.warn(`saving the run to history failed: ${e}`));
    const choice = await vscode.window.showErrorMessage(
      `FlowLens: couldn't reach ${logged} (${safeErr}). Is the app running${req.url.startsWith('https') ? ' (try its http:// address)' : ''}? Start it in a new editor terminal.`,
      'Open terminal',
      'Copy .NET in-memory test',
    );
    if (choice === 'Open terminal') vscode.commands.executeCommand('workbench.action.terminal.new');
    if (choice === 'Copy .NET in-memory test') {
      await vscode.env.clipboard.writeText(inMemoryTest(req.verb, parsed.pathname + parsed.search, req.body));
      vscode.window.showInformationMessage('FlowLens: test copied — see the comments at the top for the 3 setup commands.');
    }
    return;
  }

  // Hook batches every 500 ms; wait for every call's recording.
  for (let waited = 0; waited < 8000 && ids.some((id) => !traces.has(id)); waited += 250) {
    await sleep(250);
    if (waited >= 1500) await pullSpans(ids.filter((id) => !traces.has(id))); // the app may have been started in another window
  }
  await sleep(500); // late child spans
  await pullSpans(ids); // parts from other services, recorded in their own windows
  const runs = ids.filter((id) => traces.has(id)).map((id) => traces.get(id)!);
  const before = baselines.get(req.label);
  const needsToken = statuses.has(401) || statuses.has(403);
  const result: RunResult = {
    summary: [
      `${[...statuses].map(([s, n]) => `${n}× ${s}`).join(', ')} · avg ${(took / Math.max(1, ids.length)).toFixed(0)} ms`,
      withToken ? 'with token' : 'without token',
      grabbed && '🔑 login saved',
      runs.length && before && '(+/−) = vs last run',
    ]
      .filter(Boolean)
      .join(' · '),
    ok: [...statuses.keys()].every((s) => s < 400),
    body,
    headers,
    sent: `${req.verb} ${req.url}\n${token ? `authorization: Bearer ${describeToken(token).preview}\n` : ''}${cookie ? 'cookie: [saved]\n' : ''}${req.body ? `\n${req.body}` : ''}`,
    recorded: runs.length > 0,
    needsToken,
    created: createdHint(headers.split('\n')[0] ?? '', headers, body),
  };
  log.info(`test request ${req.verb} ${logged}: ${result.summary}, ${runs.length} recorded`);
  if (ids.length) setRec(runs.length ? 'on' : 'off', origin);
  await storeSaved(ctx, { ...(await loadSaved(ctx)), [req.label]: { request: req, result, savedAt: Date.now() } });
  if (agent && ids.length) {
    const step = { ...req, times: 1 };
    await updatePlan(ctx, (p) => {
      const kept = p.fresh || Date.now() - p.savedAt > 3_600_000 ? [] : p.runs;
      return { ...p, fresh: false, runs: [...kept, step].slice(0, 1000) };
    }).catch((e) => log.warn(`saving the test plan failed: ${e}`));
  }
  if (runs.length) {
    const flow = await traceFlow(runs, before);
    baselines.set(req.label, timings(flow));
    ui.show(flow, req);
  }
  await saveRun(ctx, req, runs, result, took / Math.max(1, ids.length), agent).catch((e) => log.warn(`saving the run to history failed: ${e}`));
  ui.result(result);
  if (needsToken && !token && !cookie)
    vscode.window.showInformationMessage('FlowLens: this endpoint needs login. ▶ Run the login endpoint first, or paste a token under 🔑.');
}
