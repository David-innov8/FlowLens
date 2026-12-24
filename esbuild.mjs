import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const hookDll = 'dist/agent/FlowLens.StartupHook.dll';
const hookSha = existsSync(hookDll) ? createHash('sha256').update(readFileSync(hookDll)).digest('hex') : '';
// A bundle without a hook hash would inject an unverified DLL into every .NET app (see autoAttach), so never ship one.
if (!watch && !hookSha) throw new Error(`${hookDll} is missing — run "npm run build:agent" before "npm run build".`);

const configs = [
  { entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', external: ['vscode'] },
  { entryPoints: ['webview/main.tsx'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife' },
].map((c) => ({
  ...c,
  bundle: true,
  sourcemap: watch,
  minify: !watch,
  define: {
    'process.env.NODE_ENV': watch ? '"development"' : '"production"',
    __HOOK_SHA256__: JSON.stringify(hookSha),
  },
  logLevel: 'info',
}));

mkdirSync('dist', { recursive: true });
copyFileSync('webview/host.html', 'dist/host.html');

for (const config of configs) {
  if (watch) await (await esbuild.context(config)).watch();
  else await esbuild.build(config);
}
