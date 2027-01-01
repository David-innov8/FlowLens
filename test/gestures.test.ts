import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('chart: scrolling pans in any direction, pinch and Cmd/Ctrl + scroll zoom', () => {
  const web = readFileSync('webview/main.tsx', 'utf8');
  assert.match(web, /\n\s*panOnScroll\r?\n/);
  assert.match(web, /zoomOnScroll=\{false\}/);
  assert.match(web, /closest\?\.\('\.react-flow__renderer'\)/);
  assert.match(web, /window\.addEventListener\('wheel', onWheel, \{ passive: false, capture: true \}\)/);
});
