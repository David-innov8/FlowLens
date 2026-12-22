import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { resolveEntry, type EntryPoint } from './entrypoints';
import { log } from './log';
import { traces } from './otlp';
import { inMemoryTest, timings, traceFlow } from './recording';
import type { SavedFlow, TestRequest } from './types';

/** How a run talks to the editor: start recording, show the diagram, report the result in the Run bar. */
export type RunUi = {
  record: () => Promise<boolean>;
  show: (flow: SavedFlow, req: TestRequest) => void;
  result: (summary: string, response: string, ok: boolean) => void;
};

let last: TestRequest | undefined;
const baselines = new Map<string, Map<string, number>>(); // endpoint → box name → avg ms of the previous run
const TOKEN = 'flowlens.token';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

const isHttp = (e: EntryPoint) => /^(GET|POST|PUT|DELETE|PATCH) \//.test(e.label);
const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal|[\w-]+\.localhost)(:\d+)?(\/|$)/;

/** Run bar defaults for a diagram that starts at an HTTP endpoint (route values = 1, example body). */
export async function targetFor(ctx: vscode.ExtensionContext, entry: EntryPoint): Promise<TestRequest | undefined> {
  if (!isHttp(entry)) return;
  const [verb, route] = entry.label.split(' ');
  const base: string = ctx.workspaceState.get('flowlens.baseUrl') ?? (await guessBaseUrl());
  const body = /^(POST|PUT|PATCH)$/.test(verb) ? await exampleBody(entry) : '';
  return { label: entry.label, verb, url: base.replace(/\/$/, '') + route.replace(/\{[^}]+\}|:\w+/g, '1'), body, times: 1 };
}

/** Calls an endpoint of the app running on this machine (N times), then opens the recorded flow with slow spots marked. */
export async function sendTestRequest(ctx: vscode.ExtensionContext, entries: EntryPoint[], ui: RunUi) {
  const pick = await vscode.window.showQuickPick(
    entries.filter(isHttp).map((e) => ({ label: e.label, description: e.description, e })),
    { placeHolder: 'Which endpoint should FlowLens call?', matchOnDescription: true },
  );
  if (!pick) return;
  const [verb, route] = pick.e.label.split(' ');
  const base = await vscode.window.showInputBox({
    prompt: 'Where is your app running? (must be on this machine)',
    value: ctx.workspaceState.get('flowlens.baseUrl') ?? (await guessBaseUrl()),
  });
  if (!base) return;

  let path = route;
  for (const p of route.match(/\{[^}]+\}|:\w+/g) ?? []) {
    const name = p.replace(/^[{:]\*?/, '').replace(/[:?}].*$/, '');
    const value = await vscode.window.showInputBox({ prompt: `Value for "${name}" in ${route}`, value: '1' });
    if (value === undefined) return;
    path = path.replace(p, encodeURIComponent(value));
  }
  const body = /^(POST|PUT|PATCH)$/.test(verb) ? await vscode.window.showInputBox({ prompt: 'Request body (JSON)', value: await exampleBody(pick.e) }) : '';
  if (body === undefined) return;
  const times = await vscode.window.showQuickPick(
    [
      { label: 'Once', n: 1 },
      { label: '10 times', description: 'average out noise, find slow spots', n: 10 },
      { label: '50 times', n: 50 },
    ],
    { placeHolder: 'How many times?' },
  );
  if (!times) return;
  await run(ctx, { label: pick.e.label, verb, url: base.replace(/\/$/, '') + path, body, times: times.n }, ui);
}

/** Sends the last test request again and shows what got faster or slower. */
export async function replay(ctx: vscode.ExtensionContext, ui: RunUi) {
  if (!last) {
    vscode.window.showInformationMessage('FlowLens: send a test request first ("FlowLens: Send Test Request").');
    return;
  }
  await run(ctx, last, ui);
}

export const forgetToken = async (ctx: vscode.ExtensionContext) => {
  await ctx.secrets.delete(TOKEN);
  vscode.window.showInformationMessage('FlowLens: saved token removed.');
};

/** Sends the request `times` times with its own trace ids, waits for the recordings, opens the averaged flow. */
export async function run(ctx: vscode.ExtensionContext, req: TestRequest, ui: RunUi) {
  if (!local.test(req.url)) {
    ui.result('FlowLens only sends test requests to your own machine (localhost).', '', false);
    vscode.window.showErrorMessage('FlowLens only sends test requests to your own machine (localhost).');
    return;
  }
  ctx.workspaceState.update('flowlens.baseUrl', new URL(req.url).origin);
  last = req;
  if (!(await ui.record())) return ui.result('Recording could not start — see Output → FlowLens.', '', false);
  const ids: string[] = [];
  const statuses = new Map<number, number>();
  let token = await ctx.secrets.get(TOKEN);
  let asked = false;
  let error = '';
  let took = 0;
  let response = '';
  let grabbed = false;

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `FlowLens: ${req.verb} ${req.url}`, cancellable: true },
    async (progress, cancel) => {
      for (let i = 0; i < req.times && !cancel.isCancellationRequested; i++) {
        // Our own trace id, so we know exactly which recording belongs to which call.
        const traceId = randomBytes(16).toString('hex');
        const headers: Record<string, string> = { traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01`, 'content-type': 'application/json' };
        if (token) headers.authorization = `Bearer ${token}`;
        const t = Date.now();
        try {
          const res = await fetch(req.url, { method: req.verb, headers, body: req.body || undefined });
          if ((res.status === 401 || res.status === 403) && !asked) {
            asked = true;
            const pasted = await vscode.window.showInputBox({
              password: true,
              ignoreFocusOut: true,
              prompt: `Got ${res.status}. Paste a dev token — sent as "Authorization: Bearer …" to localhost only, kept in the editor's secret storage. Esc = continue without.`,
            });
            if (pasted) {
              token = pasted.replace(/^Bearer\s+/i, '');
              await ctx.secrets.store(TOKEN, token);
              i--;
              continue;
            }
          }
          const text = await res.text();
          response = `${res.status} ${res.statusText}\n${text.slice(0, 4000)}`;
          // A login endpoint answered with a JWT: keep it for the other endpoints.
          const jwt = res.ok ? text.match(/"(?:access_?token|id_?token|token|jwt)"\s*:\s*"([\w-]+\.[\w-]+\.[\w-]+)"/i)?.[1] : undefined;
          if (jwt && jwt !== token) {
            token = jwt;
            grabbed = true;
            await ctx.secrets.store(TOKEN, jwt);
          }
          took += Date.now() - t;
          statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
          ids.push(traceId);
        } catch (e) {
          error = String((e as { cause?: unknown }).cause ?? e);
          break;
        }
        progress.report({ increment: 100 / req.times, message: `${i + 1}/${req.times}` });
      }
    },
  );

  if (error) {
    log.error(`test request ${req.verb} ${req.url} failed: ${error}`);
    ui.result(`Couldn't reach the app: ${error}`, '', false);
    const choice = await vscode.window.showErrorMessage(
      `FlowLens: couldn't reach ${req.url} (${error}). Is the app running${req.url.startsWith('https') ? ' (try its http:// address)' : ''}? .NET apps can also run in memory, no server or login needed.`,
      'Copy .NET in-memory test',
    );
    if (choice) {
      const u = new URL(req.url);
      await vscode.env.clipboard.writeText(inMemoryTest(req.verb, u.pathname + u.search, req.body));
      vscode.window.showInformationMessage('FlowLens: test copied — see the comments at the top for the 3 setup commands.');
    }
    return;
  }

  if (grabbed)
    vscode.window.showInformationMessage('FlowLens: saved the login token from the response — other endpoints will now send it. "FlowLens: Forget Saved Token" removes it.');

  // Exporters send in batches (≈5 s); wait for every call's recording.
  for (let waited = 0; waited < 15000 && ids.some((id) => !traces.has(id)); waited += 500) await sleep(500);
  await sleep(1000); // late child spans
  const runs = ids.filter((id) => traces.has(id)).map((id) => traces.get(id)!);
  const before = baselines.get(req.label);
  const summary = `${[...statuses].map(([s, n]) => `${n}× ${s}`).join(', ')} · avg ${(took / Math.max(1, ids.length)).toFixed(0)} ms${grabbed ? ' · 🔑 token saved' : ''}`;
  const ok = [...statuses.keys()].every((s) => s < 400);
  log.info(`test request ${req.verb} ${req.url}: ${summary}, ${runs.length} recorded`);
  if (!runs.length) {
    ui.result(`${summary} · no recording arrived`, response, ok);
    const choice = await vscode.window.showWarningMessage(
      `FlowLens: got ${summary}, but no recording arrived. Does your app have the OpenTelemetry setup?`,
      'Copy setup',
    );
    if (choice) vscode.commands.executeCommand('flowlens.copySetup');
    return;
  }
  const flow = await traceFlow(runs, before);
  baselines.set(req.label, timings(flow));
  ui.show(flow, req);
  ui.result(`${summary}${before ? ' · (+/−) = vs last run' : ''}`, response, ok);
}
