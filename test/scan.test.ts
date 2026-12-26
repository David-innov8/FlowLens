import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as vscode from './vscode'; // same module the source gets for 'vscode' when testing
import { findEntryPoints } from '../src/entrypoints';
import { mermaid } from '../src/share';
import type { MethodNode } from '../src/types';

test('finds entry points across frameworks', async () => {
  const dir = join(process.cwd(), 'test', 'fixtures');
  vscode.workspace.findFiles = async () => readdirSync(dir).map((f) => vscode.Uri.file(join(dir, f)));
  const labels = (await findEntryPoints()).map((e) => e.label).sort();
  assert.deepEqual(labels, [
    'GET /api/Items/Mine',
    'GET /api/items/mine',
    'GET /api/payouts/{id}',
    'GET /items/{item_id}',
    'GET /users/:id',
    'GET /wallets/{id}',
    'JOB CleanupWorker.ExecuteAsync',
    'POST /api/payouts',
    'POST /login',
    'POST /transfers',
    'QUEUE TransferRequested',
  ]);
});

test('mermaid export draws each edge kind', () => {
  const node = (id: string, name: string): MethodNode => ({ id, name, detail: '', uri: '', range: { start: 0, end: 0 }, code: '', external: false, isInterface: false });
  const text = mermaid({
    root: 'a',
    nodes: [node('a', 'Api.Pay'), { ...node('b', 'IBank.Send'), isInterface: true }, node('c', 'Bank.Send'), { ...node('d', 'Ledger "main"'), timing: '3 ms' }],
    edges: [
      { from: 'a', to: 'b', callSiteLines: [] },
      { from: 'b', to: 'c', callSiteLines: [], viaInterface: true },
      { from: 'c', to: 'd', callSiteLines: [], viaHttp: true },
    ],
    expanded: [],
    pinned: [],
  });
  assert.equal(
    text,
    ['flowchart TD', '  n0["Api.Pay"]', '  n1["◇ IBank.Send"]', '  n2["Bank.Send"]', '  n3["Ledger #quot;main#quot; (3 ms)"]', '  n0 --> n1', '  n1 -.-> n2', '  n2 -. http .-> n3'].join('\n'),
  );
});
