import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { traces, type Span } from './otlp';

// Every editor window with FlowLens records on its own port. Windows find each other through ~/.flowlens/windows/<pid>.json
// (signed with the shared secret) and prove peer requests with an HMAC so the raw secret is never sent to unverified ports.

export type Peer = { pid: number; name: string; port: number; outside: boolean };

const SECRET_MAX_AGE = 24 * 3_600_000;
const dir = (sub = '') => {
  const d = join(process.env.FLOWLENS_HOME ?? join(homedir(), '.flowlens'), sub);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
};
const same = (a = '', b = '') => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

const hasLivePeer = () =>
  readdirSync(dir('windows')).some((f) => {
    try {
      const { pid } = JSON.parse(readFileSync(join(dir('windows'), f), 'utf8'));
      return pid !== process.pid && (process.kill(pid, 0), true);
    } catch {
      return false;
    }
  });

let key: string | undefined;
/** Created once for all live windows; rotated after 24 h when no other FlowLens window is running. */
export function secret() {
  if (key) return key;
  const file = join(dir(), 'secret');
  try {
    const expired = Date.now() - statSync(file).mtimeMs > SECRET_MAX_AGE;
    const valid = /^[0-9a-f]{64}$/.test(readFileSync(file, 'utf8').trim());
    if ((!valid || expired) && !hasLivePeer()) rmSync(file, { force: true });
  } catch {}
  const tmp = `${file}.${process.pid}`;
  const fresh = randomBytes(32).toString('hex');
  writeFileSync(tmp, fresh, { mode: 0o600 });
  try {
    linkSync(tmp, file);
  } catch {} // another window made it first
  rmSync(tmp, { force: true });
  const loaded = readFileSync(file, 'utf8').trim();
  return (key = /^[0-9a-f]{64}$/.test(loaded) ? loaded : fresh);
}

/** HMAC proof derived from `~/.flowlens/secret` so raw secret material is never sent to peer ports. */
export const peerProof = (msg: string) => createHmac('sha256', secret()).update(msg).digest('hex');
export const verifyPeer = (port: number, what: string, body: string, sig = '') => same(sig, peerProof(`${port}:${what}:${body}`));

/** Proof on the *answer*: a rogue local process that takes a freed peer port cannot fake a reply either. */
export const peerReplyProof = (payload: string) => createHmac('sha256', secret()).update(`reply:${payload}`).digest('hex');
export const signReply = (data: unknown) => {
  const payload = JSON.stringify(data ?? null);
  return { sig: peerReplyProof(payload), payload };
};

let hookId: string | undefined;
/** Tells other windows where this one records (`port` undefined = not recording) and whether it has the port for outside apps. */
export function announce(port: number | undefined, outside: boolean, hookToken?: string) {
  if (hookToken) hookId = createHash('sha256').update(hookToken).digest('hex').slice(0, 16); // lets the .NET recorder find a moved port
  const file = join(dir('windows'), `${process.pid}.json`);
  if (!port) return rmSync(file, { force: true });
  const entry = { pid: process.pid, name: vscode.workspace.name ?? 'window', port, outside, hook: hookId, sig: peerProof(`${process.pid}:${port}`) };
  writeFileSync(`${file}.tmp`, JSON.stringify(entry), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** Other open windows that record (verified by HMAC signature). Entries of closed windows are removed. */
export function peers(): Peer[] {
  return readdirSync(dir('windows'))
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      try {
        const p: Peer & { sig?: string } = JSON.parse(readFileSync(join(dir('windows'), f), 'utf8'));
        if (p.pid === process.pid || !same(p.sig, peerProof(`${p.pid}:${p.port}`))) return [];
        process.kill(p.pid, 0); // throws when that window is gone
        return [{ pid: p.pid, name: p.name, port: p.port, outside: p.outside }];
      } catch (e) {
        if ((e as { code?: string }).code === 'ESRCH') rmSync(join(dir('windows'), f), { force: true });
        return [];
      }
    });
}

export async function ask<T>(p: Peer, what: string, body?: unknown, timeout = 5000): Promise<T | undefined> {
  try {
    const raw = JSON.stringify(body ?? null);
    const sig = peerProof(`${p.port}:${what}:${raw}`);
    const res = await fetch(`http://127.0.0.1:${p.port}/flowlens/${sig}/${what}`, { method: 'POST', body: raw, signal: AbortSignal.timeout(timeout) });
    if (!res.ok) return undefined;
    const reply = (await res.json()) as { sig?: string; payload?: string };
    // Only a window that knows ~/.flowlens/secret can sign its answer; anything else is ignored.
    if (typeof reply?.payload !== 'string' || !same(reply.sig ?? '', peerReplyProof(reply.payload))) return undefined;
    return JSON.parse(reply.payload) as T;
  } catch {
    return undefined;
  }
}

/** Adds the spans other windows recorded for these requests (the app ran from another window, or another service took part). */
export async function pullSpans(ids: string[]) {
  if (!ids.length) return;
  const wanted = new Set(ids);
  for (const p of peers()) {
    for (const [id, spans] of Object.entries((await ask<Record<string, Span[]>>(p, 'spans', ids)) ?? {})) {
      if (!wanted.has(id) || !Array.isArray(spans) || !spans.length) continue;
      if (!traces.has(id)) traces.set(id, []);
      const list = traces.get(id)!;
      for (const s of spans) if (list.length < 5000 && !list.some((x) => x.spanId === s.spanId)) list.push(s);
    }
  }
}
