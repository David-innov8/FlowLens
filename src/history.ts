import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { redact, redactText, type Span } from './otlp';
import { isSql, timings, traceFlow } from './recording';
import { keepMs, seal, unseal } from './request';
import type { HistoryItem, RunResult, SavedFlow, TestRequest } from './types';

// Every test run (yours or an agent's) kept for before/after in hidden editor storage (outside the repo, so Docker/git/cloud
// sync never copy them), with what was sent and answered, AES-256-GCM encrypted with the OS keychain key for flowlens.keepRunsDays days.
export type SavedRun = HistoryItem & { flow: SavedFlow; request?: TestRequest; result?: RunResult };

const dir = (ctx: vscode.ExtensionContext) => {
  const base = (ctx.storageUri ?? ctx.globalStorageUri)?.fsPath;
  return base && join(base, 'runs');
};

const secretHeader = /^((?:set-)?cookie|(?:proxy-)?authorization|[\w-]*(?:token|secret|api-?key|auth)[\w-]*):.*$/gim;

/** `httpMs`: average answer time, used when no recording arrived. */
export async function saveRun(ctx: vscode.ExtensionContext, req: TestRequest, runs: Span[][], result: RunResult, httpMs: number, agent = false) {
  const d = dir(ctx);
  if (!d || vscode.workspace.isTrusted === false) return;
  const label = req.label;
  const repo = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const git = (...args: string[]) =>
    repo
      ? promisify(execFile)('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo }).then(
          (r) => r.stdout.trim(),
          () => undefined,
        )
      : Promise.resolve(undefined);
  const took = runs.map((s) => Math.max(...s.map((x) => x.end)) - Math.min(...s.map((x) => x.start)));
  const at = Date.now();
  const recorded = runs.length > 0;
  // No recording: one box for the request, so the Response box still hangs off something.
  const lone: SavedFlow = {
    root: 'request',
    nodes: [{ id: 'request', name: label, detail: 'not recorded', uri: '', range: { start: 0, end: 0 }, code: '', external: false, isInterface: false, spanOnly: true }],
    edges: [],
    expanded: [],
    pinned: [],
  };
  // Always redacted and encrypted before touching disk: secrets in bodies keep their shape (password: [redacted]).
  const run: SavedRun = {
    id: `${at}-${label.replace(/\W+/g, '-').replace(/^-|-$/g, '')}`,
    label,
    at,
    ok: result.ok,
    runs: runs.length,
    ms: Math.round(recorded ? took.reduce((a, b) => a + b, 0) / runs.length / 1000 : httpMs),
    sql: recorded ? Math.round(runs.flat().filter(isSql).length / runs.length) : 0,
    commit: await git('rev-parse', '--short', 'HEAD'),
    changed: !!(await git('status', '--porcelain')),
    recorded,
    agent,
    flow: recorded ? await traceFlow(runs.map((s) => s.map(redact))) : lone,
    request: { ...req, url: redactText(req.url), body: redactText(req.body) },
    result: { ...result, body: redactText(result.body), headers: redactText(result.headers.replace(secretHeader, '$1: [redacted]')), sent: redactText(result.sent) },
  };
  await mkdir(d, { recursive: true, mode: 0o700 });
  await writeFile(join(d, `${run.id}.enc`), await seal(ctx, run), { mode: 0o600 });
  // The request exactly as sent (secrets included), so it can be run again: kept only keepRequestsHours, like the Run bar's.
  await writeFile(join(d, `${run.id}.raw.enc`), await seal(ctx, req), { mode: 0o600 });
}

/** The request of a saved run exactly as sent, while it is younger than keepRequestsHours. */
export async function loadRawRequest(ctx: vscode.ExtensionContext, id: string): Promise<TestRequest | undefined> {
  const d = dir(ctx);
  if (!d || !/^[\w-]+$/.test(id) || Date.now() - Number(id.split('-')[0]) > keepMs()) return;
  return readFile(join(d, `${id}.raw.enc`), 'utf8').then(
    (raw) => unseal<TestRequest>(ctx, raw),
    () => undefined,
  );
}

/** Saved runs, newest first. */
export async function listRuns(ctx: vscode.ExtensionContext): Promise<SavedRun[]> {
  const d = dir(ctx);
  if (!d) return [];
  const files = (await readdir(d).catch(() => [] as string[])).filter((f) => f.endsWith('.enc') && !f.endsWith('.raw.enc'));
  const runs = await Promise.all(files.map((f) => readFile(join(d, f), 'utf8').then((raw) => unseal<SavedRun>(ctx, raw), () => undefined).catch(() => undefined)));
  return runs.filter((r): r is SavedRun => !!r).sort((a, b) => b.at - a.at);
}

export async function loadRun(ctx: vscode.ExtensionContext, id: string): Promise<SavedRun> {
  const d = dir(ctx);
  if (!d) throw new Error('No workspace storage available.');
  if (!/^[\w-]+$/.test(id)) throw new Error('Invalid run id.');
  return unseal<SavedRun>(ctx, await readFile(join(d, `${basename(id)}.enc`), 'utf8'));
}

export async function pruneRuns(ctx: vscode.ExtensionContext) {
  const d = dir(ctx);
  const keep = Math.min(365, Math.max(1, Number(vscode.workspace.getConfiguration('flowlens').get('keepRunsDays', 30)) || 30)) * 86_400_000;
  for (const f of d ? await readdir(d).catch(() => [] as string[]) : []) {
    if (Date.now() - Number(f.split('-')[0]) > (f.endsWith('.raw.enc') ? keepMs() : keep)) await rm(join(d!, f), { force: true });
  }
}

export async function clearRuns(ctx: vscode.ExtensionContext) {
  const d = dir(ctx);
  if (d) await rm(d, { recursive: true, force: true });
}

export const describeRun = (r: HistoryItem) =>
  `${new Date(r.at).toLocaleString()}${r.commit ? ` @${r.commit}${r.changed ? '+changes' : ''}` : ''} — ${r.ms} ms, ${r.recorded === false ? 'not recorded' : `${r.sql} SQL`}${r.agent ? ', by AI agent' : ''}`;

/** The newer run's flow with "+/−ms vs before" on each box, a one-line summary and the boxes that changed most. */
export function compare(a: SavedRun, b: SavedRun) {
  const [before, after] = a.at < b.at ? [a, b] : [b, a];
  const was = timings(before.flow);
  const now = timings(after.flow);
  const changes = [...now].filter(([n]) => was.has(n)).map(([n, t]) => [n, was.get(n)!, t] as const);
  const gone = [...was.keys()].filter((n) => !now.has(n));
  const added = [...now.keys()].filter((n) => !was.has(n));
  const flow: SavedFlow = {
    ...after.flow,
    nodes: after.flow.nodes.map((n) => {
      const timing = n.timing?.replace(/ \([+-][\d.]+\)/, ''); // drop the "vs last run" of the moment it was recorded
      const w = was.get(n.name);
      const d = (now.get(n.name) ?? 0) - (w ?? 0);
      return { ...n, timing: timing && (w === undefined ? `${timing} · new` : timing.replace(' ms', ` ms (${d >= 0 ? '+' : ''}${d.toFixed(1)})`)) };
    }),
  };
  const x = before.ms / Math.max(1, after.ms);
  const note = [
    `${after.label}: before ${describeRun(before)} → after ${describeRun(after)}`,
    x >= 1 ? `${x.toFixed(1)}× faster` : `${(1 / x).toFixed(1)}× slower`,
    gone.length && `gone: ${gone.join(', ')}`,
    added.length && `new: ${added.join(', ')}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return { flow, note, changes: changes.sort((p, q) => Math.abs(q[2] - q[1]) - Math.abs(p[2] - p[1])) };
}
