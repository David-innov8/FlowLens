import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecording, startRecording, stopRecording, traces, type Span } from '../src/otlp';
import { announce, peerProof, peers, pullSpans, secret, signReply, verifyPeer } from '../src/windows';

const span = (traceId: string, spanId: string, name: string): Span => ({ traceId, spanId, parentId: '', name, start: 0, end: 1, attrs: {} });

test('windows: one shared secret, peers list skips this and closed windows, spans pulled from other windows', async () => {
  assert.match(secret(), /^[0-9a-f]{64}$/);
  assert.equal(secret(), secret());

  // Another window (pid of a live process) that recorded the middleware part of request "t1".
  const seenUrls: string[] = [];
  const other = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seenUrls.push(req.url!);
      const [, , sig, what] = req.url!.split('/');
      if (!verifyPeer((other.address() as { port: number }).port, what, body, sig) || what !== 'spans') return res.writeHead(404).end();
      const ids: string[] = JSON.parse(body);
      res.end(JSON.stringify(signReply(Object.fromEntries(ids.map((id) => [id, id === 't1' ? [span('t1', 'mw', 'GET /mw'), span('t1', 'a', 'dup')] : []])))));
    });
  });
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  const otherPort = (other.address() as { port: number }).port;
  const dir = join(process.env.FLOWLENS_HOME!, 'windows');
  announce(1, false); // creates the folder
  writeFileSync(join(dir, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, name: 'Middleware', port: otherPort, outside: true, sig: peerProof(`${process.ppid}:${otherPort}`) }));
  writeFileSync(join(dir, '1.json'), JSON.stringify({ pid: 1, name: 'SpoofedNoSig', port: otherPort, outside: false }));
  writeFileSync(join(dir, '999999.json'), JSON.stringify({ pid: 999999, name: 'Closed', port: 1, outside: false, sig: peerProof('999999:1') }));

  try {
    announce(1234, false);
    assert.deepEqual(peers().map((p) => p.name), ['Middleware']); // skips this window, closed ones and unsigned/spoofed ones
    assert.equal(existsSync(join(dir, '999999.json')), false);

    traces.set('t1', [span('t1', 'a', 'POST /login')]);
    await pullSpans(['t1', 't2']);
    assert.deepEqual(traces.get('t1')!.map((s) => s.name), ['POST /login', 'GET /mw']); // merged, no duplicate
    assert.ok(seenUrls.length > 0 && seenUrls.every((u) => !u.includes(secret())), 'raw secret never sent to peer ports');
    assert.equal(traces.has('t2'), false);

    announce(undefined, false);
    assert.equal(existsSync(join(dir, `${process.pid}.json`)), false);
  } finally {
    other.close();
    traces.clear();
  }
});

test('receiver: a busy port is not "recording"; port 0 picks a free one; /flowlens/ paths go to the peer handler', async () => {
  const blocker = createServer();
  await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
  const busy = (blocker.address() as { port: number }).port;
  try {
    await assert.rejects(startRecording(busy, '127.0.0.1', true, () => {}));
    assert.equal(isRecording(), false);

    const port = await startRecording(0, '127.0.0.1', true, () => {}, async (url) => (url.endsWith('/hello') ? { hi: 1 } : undefined));
    assert.ok(port > 0 && isRecording());
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/flowlens/x/hello`, { method: 'POST' })).json(), { hi: 1 });
    assert.equal((await fetch(`http://127.0.0.1:${port}/flowlens/x/other`, { method: 'POST' })).status, 404);
  } finally {
    blocker.close();
    stopRecording();
  }
  assert.equal(isRecording(), false);
});
