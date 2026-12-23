import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { createServer, type Server } from 'node:http';
import * as vscode from 'vscode';
import { log } from './log';
import { isRequest, redact, traces, type Span } from './otlp';
import { traceFlow, traceLabel } from './recording';
import type { SavedFlow } from './types';

// Read-only MCP server (Streamable HTTP, JSON answers) so AI agents can read recordings: 127.0.0.1 only, Bearer secret required.
// Agents get timings, findings, file:line, method code and SQL with values hidden — never tokens, headers or request/response bodies.

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
let server: Server | undefined;
let registered: vscode.Disposable | undefined;
let version = '0';

const tools = [
  {
    name: 'flowlens_list_runs',
    description: 'Lists the requests FlowLens recorded from the running app: endpoint, number of runs, average and slowest time, failures. Start here.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'flowlens_get_findings',
    description:
      'Findings for one recorded endpoint: where the time goes (slowest first), warnings (N+1, queries/calls one after another, far-away database), errors, and the call tree with file:line. Open those files to suggest fixes.',
    inputSchema: { type: 'object', properties: { endpoint: { type: 'string', description: 'Endpoint from flowlens_list_runs, e.g. "POST /api/auth/login"' } }, required: ['endpoint'] },
  },
  {
    name: 'flowlens_get_box',
    description: 'One box of an endpoint\'s flow: timing per call (avg/min/max), warnings, error, file:line and its code (method source, or the SQL with values hidden).',
    inputSchema: {
      type: 'object',
      properties: { endpoint: { type: 'string' }, box: { type: 'string', description: 'Box name from flowlens_get_findings, e.g. "SELECT promoters" or "LoginHandler.Handle"' } },
      required: ['endpoint', 'box'],
    },
  },
];

const endpoints = () => {
  const groups = new Map<string, Span[][]>();
  for (const spans of [...traces.values()].filter(isRequest)) groups.set(traceLabel(spans).label, [...(groups.get(traceLabel(spans).label) ?? []), spans]);
  return groups;
};

async function flowOf(endpoint: string): Promise<[string, number, SavedFlow]> {
  const groups = endpoints();
  const label = groups.has(endpoint) ? endpoint : [...groups.keys()].find((l) => l.toLowerCase().includes(String(endpoint).toLowerCase()));
  if (!label) throw new Error(`No recording of "${endpoint}". Recorded: ${[...groups.keys()].join(', ') || 'nothing yet — run the request in the app first'}.`);
  const runs = groups.get(label)!;
  return [label, runs.length, await traceFlow(runs.map((spans) => spans.map(redact)))]; // values hidden even if hideSecrets is off
}

const where = (n: SavedFlow['nodes'][number]) => (n.uri ? `${vscode.workspace.asRelativePath(vscode.Uri.parse(n.uri))}:${n.range.start + 1}` : n.detail || 'no source');

async function call(name: string, args: Record<string, string>) {
  if (name === 'flowlens_list_runs') {
    const lines = [...endpoints()].map(([label, runs]) => {
      const took = runs.map((s) => (Math.max(...s.map((x) => x.end)) - Math.min(...s.map((x) => x.start))) / 1000);
      const failed = runs.filter((s) => s.some((x) => x.error)).length;
      return `- ${label} — ${runs.length} run(s), avg ${(took.reduce((a, b) => a + b, 0) / runs.length).toFixed(0)} ms, slowest ${Math.max(...took).toFixed(0)} ms${failed ? `, ${failed} with errors` : ''}`;
    });
    return lines.length ? `Recorded requests:\n${lines.join('\n')}` : 'Nothing recorded yet. Start the app from the editor (FlowLens records .NET apps automatically) and send a request.';
  }
  const [label, runs, flow] = await flowOf(args.endpoint);
  if (name === 'flowlens_get_box') {
    const n = flow.nodes.find((b) => b.name.toLowerCase() === String(args.box).toLowerCase()) ?? flow.nodes.find((b) => b.name.toLowerCase().includes(String(args.box).toLowerCase()));
    if (!n) throw new Error(`No box "${args.box}" in ${label}. Boxes: ${flow.nodes.map((b) => b.name).join(', ')}.`);
    return [
      `# ${n.name} (${where(n)})`,
      `Time: ${n.timing ?? '-'}`,
      n.stats && `Per call: ${n.stats.calls}× per request, avg ${n.stats.avg} ms, min ${n.stats.min} ms, max ${n.stats.max} ms`,
      ...(n.warnings ?? []).map((w) => `Warning: ${w}`),
      n.error && `Error: ${n.error}`,
      n.code && `\`\`\`\n${n.code.split('\n').slice(0, 120).join('\n')}\n\`\`\``,
    ]
      .filter(Boolean)
      .join('\n');
  }
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const tree: string[] = [];
  const walk = (id: string, depth: number) => {
    const n = byId.get(id);
    if (!n || tree.length > 200) return;
    tree.push(`${'  '.repeat(depth)}- ${n.name} — ${n.timing ?? ''}${n.error ? ' — FAILED' : ''} (${where(n)})`);
    for (const e of flow.edges.filter((e) => e.from === id)) walk(e.to, depth + 1);
  };
  for (const root of [flow.root, ...flow.pinned]) walk(root, 0);
  const warned = flow.nodes.filter((n) => n.warnings);
  const failed = flow.nodes.filter((n) => n.error);
  return [
    `# ${label} — ${runs} recorded run(s)`,
    'Times are averages per request. "in SQL/HTTP" = time in queries/calls below that method; "in code" = the method\'s own work.',
    '## Slowest (own time, worst first)',
    ...[...flow.nodes]
      .filter((n) => n.heat)
      .sort((a, b) => b.heat! - a.heat!)
      .slice(0, 8)
      .map((n, i) => `${i + 1}. ${n.name} — ${n.timing} (${where(n)})${n.spanOnly && n.code ? `\n   ${n.code.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`),
    '## Warnings',
    ...(warned.length ? warned.flatMap((n) => n.warnings!.map((w) => `- ${n.name}: ${w}`)) : ['- none']),
    '## Errors',
    ...(failed.length ? failed.map((n) => `- ${n.name}: ${n.error}`) : ['- none']),
    '## Call tree',
    ...tree,
  ].join('\n');
}

async function answer(msg: { method: string; params?: Record<string, unknown> }) {
  if (msg.method === 'initialize') {
    const asked = String(msg.params?.protocolVersion);
    return {
      protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'flowlens', version },
      instructions: 'FlowLens records requests of the app the user runs. Call flowlens_list_runs, then flowlens_get_findings for a slow endpoint, then read the files it names and suggest fixes.',
    };
  }
  if (msg.method === 'ping') return {};
  if (msg.method === 'tools/list') return { tools };
  if (msg.method === 'tools/call') {
    try {
      return { content: [{ type: 'text', text: await call(String(msg.params?.name), (msg.params?.arguments ?? {}) as Record<string, string>) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: (e as Error).message }], isError: true };
    }
  }
  throw Object.assign(new Error(`Unknown method ${msg.method}`), { code: -32601 });
}

const secret = async (ctx: vscode.ExtensionContext) => {
  let s = await ctx.secrets.get('flowlens.mcp');
  if (!s) await ctx.secrets.store('flowlens.mcp', (s = randomBytes(32).toString('hex')));
  return s;
};
const url = () => `http://127.0.0.1:${vscode.workspace.getConfiguration('flowlens').get('mcp.port', 4319)}/mcp`;

export function stopMcp() {
  server?.close();
  server = undefined;
  registered?.dispose();
  registered = undefined;
}

/** Starts the server and registers it with Cursor or VS Code; off while "flowlens.ai.enabled" is false. */
export async function startMcp(ctx: vscode.ExtensionContext) {
  stopMcp();
  if (!vscode.workspace.getConfiguration('flowlens').get('ai.enabled', true)) return;
  version = ctx.extension.packageJSON.version;
  const headers = { Authorization: `Bearer ${await secret(ctx)}` };
  const s = createServer(async (req, res) => {
    if (req.headers.authorization !== headers.Authorization) return res.writeHead(401).end();
    if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    let msg: { id?: number | string; method: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(body);
    } catch {
      return res.writeHead(400).end();
    }
    if (msg.id === undefined) return res.writeHead(202).end(); // notification
    const reply = await answer(msg).then(
      (result) => ({ jsonrpc: '2.0', id: msg.id, result }),
      (e) => ({ jsonrpc: '2.0', id: msg.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } }),
    );
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  try {
    await new Promise<void>((ok, fail) => s.once('error', fail).listen(Number(new URL(url()).port), '127.0.0.1', ok));
  } catch (e) {
    log.error(`MCP server can't listen on ${url()} (${e}) — change "flowlens.mcp.port"`);
    return;
  }
  server = s;
  const api = vscode as unknown as {
    cursor?: { mcp?: { registerServer(c: object): void; unregisterServer(name: string): void } };
    lm?: { registerMcpServerDefinitionProvider?(id: string, p: object): vscode.Disposable };
    McpHttpServerDefinition?: new (label: string, uri: vscode.Uri, headers: Record<string, string>) => object;
  };
  if (api.cursor?.mcp) {
    api.cursor.mcp.registerServer({ name: 'flowlens', server: { url: url(), headers } });
    registered = { dispose: () => api.cursor!.mcp!.unregisterServer('flowlens') };
  } else if (api.lm?.registerMcpServerDefinitionProvider && api.McpHttpServerDefinition) {
    const Def = api.McpHttpServerDefinition;
    registered = api.lm.registerMcpServerDefinitionProvider('flowlens', { provideMcpServerDefinitions: () => [new Def('FlowLens', vscode.Uri.parse(url()), headers)] });
  }
  log.info(`MCP server for AI agents on ${url()}`);
}

/** Registers FlowLens in Claude Code for this project (stored in ~/.claude.json, not in the repo). Returns an error text, or undefined when done. */
export async function claudeSetup(ctx: vscode.ExtensionContext, cwd: string) {
  const claude = (args: string[]) => promisify(execFile)('claude', args, { cwd });
  try {
    await claude(['mcp', 'remove', 'flowlens', '--scope', 'local']).catch(() => {}); // not added yet: fine
    await claude(['mcp', 'add', '--transport', 'http', '--scope', 'local', 'flowlens', url(), '--header', `Authorization: Bearer ${await secret(ctx)}`]);
  } catch (e) {
    return (e as { code?: string }).code === 'ENOENT' ? 'the "claude" command was not found (install Claude Code first)' : String((e as Error).message);
  }
}

/** For agents the editor can't register with (Claude Code, other tools): an .mcp.json entry with the secret. */
export const mcpConfig = async (ctx: vscode.ExtensionContext) =>
  JSON.stringify({ mcpServers: { flowlens: { type: 'http', url: url(), headers: { Authorization: `Bearer ${await secret(ctx)}` } } } }, null, 2);
