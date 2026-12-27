import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { draftPaths, happyPrompt, pathRank } from '../src/paths';

test('happy paths put login first, then create, then read, and mark missing ids or bodies', () => {
  const steps = draftPaths([
    { label: 'GET /api/events/{id}', body: '' },
    { label: 'DELETE /api/events/{id}', body: '' },
    { label: 'POST /api/events', body: '{"title":"hi"}' },
    { label: 'POST /api/login', body: '{"email":"a@b.c","password":"x"}' },
    { label: 'PUT /api/events/{id}', body: '{}' },
    { label: 'GET /api/events', body: '' },
  ]);
  assert.deepEqual(
    steps.map((s) => s.label),
    ['POST /api/login', 'POST /api/events', 'GET /api/events', 'GET /api/events/{id}', 'PUT /api/events/{id}', 'DELETE /api/events/{id}'],
  );
  assert.equal(steps[0].needs, undefined);
  assert.equal(steps.find((s) => s.label === 'GET /api/events/{id}')?.needs, 'id');
  assert.equal(steps.find((s) => s.label === 'PUT /api/events/{id}')?.needs, 'id');
  assert.equal(draftPaths([{ label: 'POST /api/blank', body: '{}' }])[0].needs, 'body');
  assert.ok(pathRank('POST /api/login') < pathRank('POST /api/events'));
  assert.ok(pathRank('POST /api/events') < pathRank('GET /api/events'));
});

test('happy-path skill and prompt stay local, keep the token hidden, and name the FlowLens tools', () => {
  const skill = readFileSync('.cursor/skills/flowlens-happy-paths/SKILL.md', 'utf8');
  const prompt = happyPrompt([{ label: 'POST /api/login', body: '{"email":"a"}' }]);
  for (const text of [skill, prompt]) {
    assert.match(text, /localhost|this computer/i);
    assert.match(text, /flowlens_list_endpoints|FlowLens MCP/);
    assert.match(text, /login/i);
    assert.match(text, /token/i);
    assert.doesNotMatch(text, /https?:\/\/(?!localhost|127\.0\.0\.1)/);
    assert.doesNotMatch(text, /print the token|dump the token|paste your token/i);
  }
  assert.match(skill, /flowlens_run/);
  assert.match(skill, /flowlens_status/);
  assert.match(skill, /Created ids/);
  assert.match(skill, /Do not run shell commands/);
});

test('Happy paths list is wired: scan, click a step, and show time or a blocker', () => {
  const web = readFileSync('webview/main.tsx', 'utf8');
  const ext = readFileSync('src/extension.ts', 'utf8');
  assert.match(web, />\s*Happy paths\s*</);
  assert.match(web, /paths:scan/);
  assert.match(web, /paths:run/);
  assert.match(web, /paths:ask/);
  assert.match(web, /s\.summary/);
  assert.match(web, /s\.needs/);
  assert.match(ext, /case 'paths:scan'/);
  assert.match(ext, /case 'paths:run'/);
  assert.match(ext, /case 'paths:ask'/);
  assert.match(ext, /draftPaths\(/);
  assert.match(ext, /happyPrompt\(/);
  assert.match(readFileSync('src/mcp.ts', 'utf8'), /happy.path|happy-paths/i);
});
