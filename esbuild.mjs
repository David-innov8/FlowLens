import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const configs = [
  { entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', external: ['vscode'] },
  { entryPoints: ['webview/main.tsx'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife' },
].map((c) => ({
  ...c,
  bundle: true,
  sourcemap: watch,
  minify: !watch,
  define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' },
  logLevel: 'info',
}));

for (const config of configs) {
  if (watch) await (await esbuild.context(config)).watch();
  else await esbuild.build(config);
}
