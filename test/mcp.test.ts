import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { mcpConfig, startMcp, stopMcp } from '../src/mcp';
import { traces } from '../src/otlp';
import { announce, secret } from '../src/windows';
import { settings } from './vscode';

test('MCP server: needs the secret, lists runs, gives findings and boxes without secrets', async () => {
  settings.set('mcp.port', 47319);
  const ctx = { extension: { packageJSON: { version: '9.9.9' } } } as never;
  // Recorded without hideSecrets: the MCP answer must still hide SQL values and secret attributes.
  traces.set('t1', [
    { traceId: 't1', spanId: 'r', parentId: '', name: 'POST /api/login', start: 0, end: 900_000, attrs: { 'http.route': 'api/login', 'http.request.header.authorization': 'Bearer sekret' } },
    ...[0, 1, 2].map((i) => ({ traceId: 't1', spanId: `q${i}`, parentId: 'r', name: 'db', start: 1_000 + i * 200_000, end: 150_000 + i * 200_000, attrs: { 'db.query.text': "SELECT * FROM users WHERE email = 'ada@x.io'" } })),
  ]);
  await startMcp(ctx);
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
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.deepEqual([init.protocolVersion, init.serverInfo.version], ['2025-03-26', '9.9.9']);
    const notified = await fetch(url, { method: 'POST', body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
    assert.equal(notified.status, 202);
    assert.deepEqual((await rpc('tools/list')).tools.map((t: { name: string }) => t.name), ['flowlens_list_runs', 'flowlens_get_findings', 'flowlens_get_box']);

    assert.match(await tool('flowlens_list_runs'), /- POST \/api\/login — 1 run\(s\), avg 900 ms/);
    const findings = await tool('flowlens_get_findings', { endpoint: 'post /api/LOGIN' });
    assert.match(findings, /^# POST \/api\/login — 1 recorded run/);
    assert.match(findings, /SELECT users: Ran 3× in one request/);
    assert.match(findings, /fastest SQL query took 149 ms/);
    const box = await tool('flowlens_get_box', { endpoint: 'login', box: 'select users' });
    assert.match(box, /Per call: 3× per request, avg 149 ms/);
    for (const text of [findings, box]) assert.ok(!/ada@x\.io|sekret/.test(text), text);
    assert.match(await tool('flowlens_get_findings', { endpoint: 'GET /nope' }), /No recording of "GET \/nope"\. Recorded: POST \/api\/login/);

    // Another window (Middleware) recorded GET /api/rates: one MCP address answers for both, labeled by project.
    const other = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { name, args } = JSON.parse(body);
        if (req.url !== `/flowlens/${secret()}/tool`) return res.writeHead(404).end();
        res.end(JSON.stringify(name === 'flowlens_list_runs' ? { text: '- GET /api/rates — 2 run(s)' } : /rates/.test(args.endpoint) ? { text: '# GET /api/rates — 2 recorded run(s)' } : { text: `No recording of "${args.endpoint}".`, isError: true }));
      });
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    announce(1, false);
    writeFileSync(join(process.env.FLOWLENS_HOME!, 'windows', `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, name: 'Middleware', port: (other.address() as { port: number }).port, outside: false }));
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
    settings.set('ai.enabled', false);
    await startMcp(ctx);
    await assert.rejects(fetch('http://127.0.0.1:47319/mcp', { method: 'POST' })); // AI off → no server
  } finally {
    stopMcp();
    settings.clear();
    traces.clear();
  }
});
