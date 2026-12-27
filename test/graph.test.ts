import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expand, known, rootAt } from '../src/graph';
import * as vscode from './vscode';

test('code map still draws calls when the C# tools have no call hierarchy', async () => {
  vscode.docs.clear();
  known.clear();
  vscode.flags.callHierarchy = false;
  vscode.docs.set('/app/AuthController.cs', {
    text: 'Task Login() {\n  ClientIp();\n}\nstring ClientIp() {\n  return "";\n}',
    methods: [
      { name: 'Login', start: 0, end: 2 },
      { name: 'ClientIp', start: 3, end: 5 },
    ],
  });
  const root = await rootAt(vscode.Uri.file('/app/AuthController.cs') as never, new vscode.Position(0, 5) as never);
  assert.equal(root?.name, 'Login');
  const added = await expand(root!.id);
  assert.deepEqual(
    added.nodes.map((n) => n.name),
    ['ClientIp'],
  );
  assert.equal(added.edges[0]?.to, added.nodes[0]?.id);
  vscode.flags.callHierarchy = true;
});
