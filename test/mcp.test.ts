import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { claudeSetup, localTool, mcpConfig, startMcp, stopMcp } from '../src/mcp';
import { traces } from '../src/otlp';
import { announce, peerProof, secret, signReply, verifyPeer } from '../src/windows';
import { settings, workspace } from './vscode';

test('MCP server: needs the secret, lists runs, gives findings and boxes without secrets', async () => {
  settings.set('mcp.port', 47319);
  const ctx = {
    extension: { packageJSON: { version: '9.9.9' } },
    workspaceState: { get: () => undefined, update: async () => {} },
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
  } as never;
  // Recorded without hideSecrets: the MCP answer must still hide SQL values and secret attributes.
  traces.set('t1', [
    { traceId: 't1', spanId: 'r', parentId: '', name: 'POST /api/login', start: 0, end: 900_000, attrs: { 'http.route': 'api/login', 'http.request.header.authorization': 'Bearer sekret' } },
    ...[0, 1, 2].map((i) => ({ traceId: 't1', spanId: `q${i}`, parentId: 'r', name: 'db', start: 1_000 + i * 200_000, end: 150_000 + i * 200_000, attrs: { 'db.query.text': "SELECT * FROM users WHERE email = 'ada@x.io'" } })),
  ]);
  await startMcp(ctx, { record: async () => true, show: () => {}, result: () => {}, token: () => {} });
  const url = JSON.parse(mcpConfig()).mcpServers.flowlens.url;
  const rpc = async (method: string, params?: object, at = url) => {
    const res = await fetch(at, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return res.status === 200 ? (await res.json()).result : res.status;
  };
  const tool = async (name: string, args = {}) => (await rpc('tools/call', { name, arguments: args })).content[0].text as string;

  try {
    assert.equal(url, `http://127.0.0.1:47319/mcp/${secret()}`);
    // Wrong address → 404, never 401 (a 401 makes Cursor start an OAuth login).
    for (const at of ['/mcp', '/mcp/wrong', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server'])
      assert.equal(await rpc('tools/list', {}, `http://127.0.0.1:47319${at}`), 404, at);
    assert.equal((await fetch('http://127.0.0.1:47319/.well-known/oauth-protected-resource')).status, 404);
    assert.equal((await fetch(url, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).status, 403);
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.deepEqual([init.protocolVersion, init.serverInfo.version], ['2025-03-26', '9.9.9']);
    const notified = await fetch(url, { method: 'POST', body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
    assert.equal(notified.status, 202);
    assert.deepEqual((await rpc('tools/list')).tools.map((t: { name: string }) => t.name), [
      'flowlens_status',
      'flowlens_list_runs',
      'flowlens_get_findings',
      'flowlens_get_box',
      'flowlens_list_endpoints',
      'flowlens_code_map',
      'flowlens_set_happy_paths',
      'flowlens_run',
      'flowlens_history',
      'flowlens_compare',
    ]);

    assert.match(await tool('flowlens_list_runs'), /- POST \/api\/login — 1 run\(s\), avg 900 ms/);
    const findings = await tool('flowlens_get_findings', { endpoint: 'post /api/LOGIN' });
    assert.match(findings, /^# POST \/api\/login — 1 recorded run/);
    assert.match(findings, /SELECT users: Ran 3× in one request/);
    assert.match(findings, /fastest SQL query took 149 ms/);
    const box = await tool('flowlens_get_box', { endpoint: 'login', box: 'select users' });
    assert.match(box, /Per call: 3× per request, avg 149 ms/);
    for (const text of [findings, box]) assert.ok(!/ada@x\.io|sekret/.test(text), text);
    assert.match(await tool('flowlens_get_findings', { endpoint: 'GET /nope' }), /No recording of "GET \/nope"\. Recorded: POST \/api\/login/);

    // flowlens_run blocks path overrides that switch host/port or jump to a different endpoint route.
    const fakeFile = join(process.env.FLOWLENS_HOME!, 'OrdersController.cs');
    writeFileSync(fakeFile, '[ApiController]\n[Route("api/orders")]\npublic class OrdersController {\n  [HttpGet("{id}")]\n  public void Get(int id) {}\n}\n');
    const prevFind = workspace.findFiles;
    workspace.findFiles = async (glob?: string) => (String(glob).includes('cs') ? [{ path: fakeFile, fsPath: fakeFile, scheme: 'file', toString: () => `file://${fakeFile}` }] : []);
    try {
      const crossPort = await rpc('tools/call', { name: 'flowlens_run', arguments: { endpoint: 'GET /api/orders/{id}', path: 'http://127.0.0.1:9999/api/orders/1' } });
      assert.equal(crossPort.isError, true);
      assert.match(crossPort.content[0].text, /must stay on/);
      const wrongRoute = await rpc('tools/call', { name: 'flowlens_run', arguments: { endpoint: 'GET /api/orders/{id}', path: '/api/admin/export' } });
      assert.equal(wrongRoute.isError, true);
      assert.match(wrongRoute.content[0].text, /match GET \/api\/orders\/\{id\}/);
      const encodedTraversal = await rpc('tools/call', { name: 'flowlens_run', arguments: { endpoint: 'GET /api/orders/{id}', path: '/api/orders/..%2fadmin' } });
      assert.equal(encodedTraversal.isError, true);
      const doubleEncoded = await rpc('tools/call', { name: 'flowlens_run', arguments: { endpoint: 'GET /api/orders/{id}', path: '/api/orders/%252e%252e%252fadmin' } });
      assert.equal(doubleEncoded.isError, true);

      // Enterprise read-only switch: flowlens.ai.allowRun = false hides and blocks flowlens_run while keeping read tools.
      settings.set('ai.allowRun', false);
      assert.equal((await rpc('tools/list')).tools.some((t: { name: string }) => t.name === 'flowlens_run'), false);
      assert.equal((await rpc('tools/call', { name: 'flowlens_run', arguments: { endpoint: 'GET /api/orders/{id}' } })).isError, true);
      settings.delete('ai.allowRun');
    } finally {
      workspace.findFiles = prevFind;
    }

    // Claude setup writes ~/.claude.json (mode 0600) directly without leaking the secret onto ps aux, and refuses to overwrite corrupt JSON.
    process.env.CLAUDE_CONFIG_FILE = join(process.env.FLOWLENS_HOME!, 'claude.json');
    assert.equal(await claudeSetup('/repo/app'), undefined);
    assert.equal(statSync(process.env.CLAUDE_CONFIG_FILE).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(process.env.CLAUDE_CONFIG_FILE, 'utf8')).projects['/repo/app'].mcpServers.flowlens.url, url);
    writeFileSync(process.env.CLAUDE_CONFIG_FILE, '{not-json');
    assert.match(String(await claudeSetup('/repo/app')), /not valid JSON/);
    assert.equal(readFileSync(process.env.CLAUDE_CONFIG_FILE, 'utf8'), '{not-json');

    // Another window (Middleware) recorded GET /api/rates: one MCP address answers for both, labeled by project.
    const other = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const [, , sig, what] = req.url!.split('/');
        if (!verifyPeer((other.address() as { port: number }).port, what, body, sig) || what !== 'tool') return res.writeHead(404).end();
        const { name, args } = JSON.parse(body);
        res.end(JSON.stringify(signReply(name === 'flowlens_list_runs' ? { text: '- GET /api/rates — 2 run(s)' } : /rates/.test(args.endpoint) ? { text: '# GET /api/rates — 2 recorded run(s)' } : { text: `No recording of "${args.endpoint}".`, isError: true })));
      });
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const otherPort = (other.address() as { port: number }).port;
    announce(1, false);
    writeFileSync(join(process.env.FLOWLENS_HOME!, 'windows', `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, name: 'Middleware', port: otherPort, outside: false, sig: peerProof(`${process.ppid}:${otherPort}`) }));
    try {
      assert.match(await tool('flowlens_list_runs'), /^## this window\n[\s\S]*POST \/api\/login[\s\S]*\n## Middleware\n- GET \/api\/rates — 2 run\(s\)$/);
      assert.equal(await tool('flowlens_list_runs', { project: 'middle' }), '## Middleware\n- GET /api/rates — 2 run(s)');
      assert.equal(await tool('flowlens_get_findings', { endpoint: 'GET /api/rates' }), '(Middleware)\n# GET /api/rates — 2 recorded run(s)');
      assert.match(await tool('flowlens_get_findings', { endpoint: 'login' }), /^\(this window\)\n# POST \/api\/login/);
      assert.match(await tool('flowlens_get_findings', { endpoint: 'GET /nope' }), /this window: No recording[\s\S]*Middleware: No recording/);
    } finally {
      other.close();
      announce(undefined, false);
    }

    stopMcp();
    Object.assign(workspace, { isTrusted: false });
    await startMcp(ctx);
    await assert.rejects(fetch('http://127.0.0.1:47319/mcp', { method: 'POST' })); // untrusted folder → no server
    Object.assign(workspace, { isTrusted: true });

    settings.set('ai.enabled', false);
    assert.equal((await localTool('flowlens_list_runs', {})).isError, true); // blocks cross-window peer calls too
    await startMcp(ctx);
    await assert.rejects(fetch('http://127.0.0.1:47319/mcp', { method: 'POST' })); // AI off → no server
  } finally {
    stopMcp();
    settings.clear();
    traces.clear();
  }
});
