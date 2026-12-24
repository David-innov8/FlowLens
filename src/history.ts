import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { redact, type Span } from './otlp';
import { isSql, timings, traceFlow } from './recording';
import { seal, unseal } from './request';
import type { HistoryItem, SavedFlow } from './types';

// Recorded runs kept for before/after in hidden editor storage (outside the repo, so Docker/git/cloud sync never copy them),
// AES-256-GCM encrypted with the OS keychain key for flowlens.keepRunsDays days.
export type SavedRun = HistoryItem & { flow: SavedFlow };

const dir = (ctx: vscode.ExtensionContext) => {
  const base = (ctx.storageUri ?? ctx.globalStorageUri)?.fsPath;
  return base && join(base, 'runs');
};

export async function saveRun(ctx: vscode.ExtensionContext, label: string, runs: Span[][], ok: boolean) {
  const d = dir(ctx);
  if (!d || !runs.length || vscode.workspace.isTrusted === false) return;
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
  const run: SavedRun = {
    id: `${at}-${label.replace(/\W+/g, '-').replace(/^-|-$/g, '')}`,
    label,
    at,
    ok,
    runs: runs.length,
    ms: Math.round(took.reduce((a, b) => a + b, 0) / runs.length / 1000),
    sql: Math.round(runs.flat().filter(isSql).length / runs.length),
    commit: await git('rev-parse', '--short', 'HEAD'),
    changed: !!(await git('status', '--porcelain')),
    flow: await traceFlow(runs.map((s) => s.map(redact))), // always redacted and encrypted before touching disk
  };
  await mkdir(d, { recursive: true, mode: 0o700 });
  await writeFile(join(d, `${run.id}.enc`), await seal(ctx, run), { mode: 0o600 });
}

/** Saved runs, newest first. */
export async function listRuns(ctx: vscode.ExtensionContext): Promise<SavedRun[]> {
  const d = dir(ctx);
  if (!d) return [];
  const files = (await readdir(d).catch(() => [] as string[])).filter((f) => f.endsWith('.enc'));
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
    if (Date.now() - Number(f.split('-')[0]) > keep) await rm(join(d!, f), { force: true });
  }
}

export async function clearRuns(ctx: vscode.ExtensionContext) {
  const d = dir(ctx);
  if (d) await rm(d, { recursive: true, force: true });
}

export const describeRun = (r: HistoryItem) =>
  `${new Date(r.at).toLocaleString()}${r.commit ? ` @${r.commit}${r.changed ? '+changes' : ''}` : ''} — ${r.ms} ms, ${r.sql} SQL`;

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
