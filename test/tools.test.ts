import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csharpVsixUrl, missingTools, tools } from '../src/tools';

test('missing language tools follow the project and the editor', () => {
  const vscode = tools(false);
  const cursor = tools(true);
  assert.equal(vscode.find((t) => t.lang === 'csharp')!.install, 'ms-dotnettools.csharp');
  assert.equal(cursor.find((t) => t.lang === 'csharp')!.install, 'ms-dotnettools.csharp');
  assert.equal(cursor.find((t) => t.lang === 'csharp')!.name, 'Microsoft C#');
  assert.equal(cursor.find((t) => t.lang === 'python')!.install, 'anysphere.python');
  assert.deepEqual(
    missingTools(vscode, ['csharp', 'go'], (id) => id === 'golang.go').map((t) => t.lang),
    ['csharp'],
  );
  assert.deepEqual(
    missingTools(cursor, ['csharp'], (id) => id === 'ms-dotnettools.csharp').map((t) => t.lang),
    [],
  );
  assert.deepEqual(
    missingTools(cursor, ['csharp'], (id) => id === 'anysphere.csharp').map((t) => t.lang),
    ['csharp'],
  );
  assert.deepEqual(
    missingTools(vscode, ['python'], () => false).map((t) => t.name),
    ['Python'],
  );
  assert.deepEqual(missingTools(vscode, [], () => false), []);
  assert.match(csharpVsixUrl('darwin', 'arm64'), /ms-dotnettools\/vsextensions\/csharp\/11\.17\.17\/vspackage\?targetPlatform=darwin-arm64$/);
});
