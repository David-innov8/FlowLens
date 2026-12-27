import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { postBrowser, startBrowser, stopBrowser } from '../src/browser';
import type { ToExtension } from '../src/types';

test('browser view stays on localhost, needs the secret, and round-trips messages', async () => {
  const dist = join(tmpdir(), `flowlens-browser-${Date.now()}`);
  mkdirSync(dist);
  writeFileSync(join(dist, 'host.html'), '<!doctype html><!--HOST_BRIDGE--><script src="webview.js"></script>');
  writeFileSync(join(dist, 'webview.js'), 'ok');
  writeFileSync(join(dist, 'webview.css'), 'body{}');
  const got: ToExtension[] = [];
  const url = await startBrowser(dist, (msg) => got.push(msg));
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/view\/[0-9a-f]{32}\/$/);
    const origin = new URL(url).origin;
    assert.equal((await fetch(`${origin}/view/wrong/`)).status, 404);
    assert.equal((await fetch(url)).status, 200);
    assert.equal(await (await fetch(`${url}webview.js`)).text(), 'ok');
    assert.equal((await fetch(`${url}msg`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{"type":"ready"}' })).status, 403);
    assert.equal((await fetch(`${url}msg`, { method: 'POST', body: '{"type":"token:reveal"}' })).status, 400);
    const posted = await fetch(`${url}msg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"type":"ready"}' });
    assert.equal(posted.status, 204);
    assert.deepEqual(got, [{ type: 'ready' }]);

    const ac = new AbortController();
    const ev = await fetch(`${url}events`, { signal: ac.signal });
    assert.equal(ev.status, 200);
    const reader = ev.body!.getReader();
    postBrowser({ type: 'graph:blank' });
    postBrowser({ type: 'token:state', preview: 'eyJhb…x9c', full: 'secret-token' });
    let text = '';
    while (!text.includes('eyJhb') && text.length < 2000) text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /"type":"graph:blank"/);
    assert.match(text, /"preview":"eyJhb…x9c"/);
    assert.doesNotMatch(text, /secret-token/);
    ac.abort();
  } finally {
    stopBrowser();
  }
});
