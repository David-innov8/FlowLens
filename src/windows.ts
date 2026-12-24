import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { traces, type Span } from './otlp';

// Every editor window with FlowLens records on its own port. Windows find each other through ~/.flowlens/windows/<pid>.json
// and talk over 127.0.0.1 with a shared secret in the URL path (same secret as the MCP address).

export type Peer = { pid: number; name: string; port: number; outside: boolean };

const dir = (sub = '') => {
  const d = join(process.env.FLOWLENS_HOME ?? join(homedir(), '.flowlens'), sub);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
};

let key: string | undefined;
/** Created once for all windows: written to a temp file, then linked into place (fails if another window was first). */
export function secret() {
  if (key) return key;
  const file = join(dir(), 'secret');
  const tmp = `${file}.${process.pid}`;
  writeFileSync(tmp, randomBytes(32).toString('hex'), { mode: 0o600 });
  try {
    linkSync(tmp, file);
  } catch {} // another window made it first
  rmSync(tmp, { force: true });
  return (key = readFileSync(file, 'utf8').trim());
}

/** Tells other windows where this one records (`port` undefined = not recording) and whether it has the port for outside apps. */
export function announce(port: number | undefined, outside: boolean) {
  const file = join(dir('windows'), `${process.pid}.json`);
  if (!port) return rmSync(file, { force: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ pid: process.pid, name: vscode.workspace.name ?? 'window', port, outside }));
  renameSync(`${file}.tmp`, file);
}

/** Other open windows that record. Entries of closed windows are removed. */
export function peers(): Peer[] {
  return readdirSync(dir('windows'))
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      try {
        const p: Peer = JSON.parse(readFileSync(join(dir('windows'), f), 'utf8'));
        if (p.pid === process.pid) return [];
        process.kill(p.pid, 0); // throws when that window is gone
        return [p];
      } catch (e) {
        if ((e as { code?: string }).code === 'ESRCH') rmSync(join(dir('windows'), f), { force: true });
        return [];
      }
    });
}

export async function ask<T>(p: Peer, what: string, body?: unknown, timeout = 5000): Promise<T | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${p.port}/flowlens/${secret()}/${what}`, { method: 'POST', body: JSON.stringify(body ?? null), signal: AbortSignal.timeout(timeout) });
    return res.ok ? ((await res.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Adds the spans other windows recorded for these requests (the app ran from another window, or another service took part). */
export async function pullSpans(ids: string[]) {
  if (!ids.length) return;
  for (const p of peers()) {
    for (const [id, spans] of Object.entries((await ask<Record<string, Span[]>>(p, 'spans', ids)) ?? {})) {
      if (!spans.length) continue;
      if (!traces.has(id)) traces.set(id, []);
      const list = traces.get(id)!;
      for (const s of spans) if (!list.some((x) => x.spanId === s.spanId)) list.push(s);
    }
  }
}
