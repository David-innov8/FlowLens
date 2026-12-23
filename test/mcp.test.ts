import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mcpConfig, startMcp, stopMcp } from '../src/mcp';
import { traces } from '../src/otlp';
import { settings } from './vscode';

test('MCP server: needs the secret, lists runs, gives findings and boxes without secrets', async () => {
  settings.set('mcp.port', 47319);
  const secrets = new Map<string, string>();
  const ctx = {
    extension: { packageJSON: { version: '9.9.9' } },
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v) },
  } as never;
  // Recorded without hideSecrets: the MCP answer must still hide SQL values and secret attributes.
  traces.set('t1', [
    { traceId: 't1', spanId: 'r', parentId: '', name: 'POST /api/login', start: 0, end: 900_000, attrs: { 'http.route': 'api/login', 'http.request.header.authorization': 'Bearer sekret' } },
    ...[0, 1, 2].map((i) => ({ traceId: 't1', spanId: `q${i}`, parentId: 'r', name: 'db', start: 1_000 + i * 200_000, end: 150_000 + i * 200_000, attrs: { 'db.query.text': "SELECT * FROM users WHERE email = 'ada@x.io'" } })),
  ]);
  await startMcp(ctx);
  const auth = JSON.parse(await mcpConfig(ctx)).mcpServers.flowlens.headers.Authorization;
  const rpc = async (method: string, params?: object, headers: Record<string, string> = { authorization: auth }) => {
    const res = await fetch('http://127.0.0.1:47319/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return res.status === 200 ? (await res.json()).result : res.status;
  };
  const tool = async (name: string, args = {}) => (await rpc('tools/call', { name, arguments: args })).content[0].text as string;

  try {
    assert.equal(await rpc('tools/list', {}, { authorization: 'Bearer wrong' }), 401);
    assert.equal(auth, `Bearer ${secrets.get('flowlens.mcp')}`);
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.deepEqual([init.protocolVersion, init.serverInfo.version], ['2025-03-26', '9.9.9']);
    const notified = await fetch('http://127.0.0.1:47319/mcp', { method: 'POST', headers: { authorization: auth }, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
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
