// Stand-in for the `vscode` module so plain logic can run under `node --test` (see "test" in package.json).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.FLOWLENS_HOME = mkdtempSync(join(tmpdir(), 'flowlens-test-')); // never the real ~/.flowlens

const uri = (path: string) => ({ path, fsPath: path, scheme: 'file', toString: () => `file://${path}` });
export const Uri = { file: uri, parse: (s: string) => uri(s.replace(/^file:\/\//, '')) };
export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}
export const SymbolKind = { Method: 5, Function: 11, Constructor: 8, Class: 4, Struct: 22, Field: 7, Property: 6, EnumMember: 21, Interface: 10 };

/** Workspace files for tests: path → source text and its methods (0-based lines). */
export const docs = new Map<string, { text: string; methods: { name: string; start: number; end: number }[] }>();
const range = (start: number, end: number) => ({
  start: new Position(start, 0),
  end: new Position(end, 0),
  contains: (r: { start: Position }) => start <= r.start.line && r.start.line <= end,
});

export const settings = new Map<string, unknown>(); // "flowlens.*" settings without the prefix
export const workspace = {
  findFiles: async (): Promise<unknown[]> => [],
  fs: { readFile: async (u: { fsPath: string }) => readFileSync(u.fsPath) },
  getConfiguration: () => ({ get: (k: string, fallback: unknown) => settings.get(k) ?? fallback, inspect: (k: string) => ({ globalValue: settings.get(k) }) }),
  asRelativePath: (u: { path: string }) => u.path.replace(/^\/app\//, ''),
  getWorkspaceFolder: (u: { path: string }) => (docs.has(u.path) ? {} : undefined),
  openTextDocument: async (u: { path: string }) => ({ lineAt: (i: number) => ({ text: docs.get(u.path)?.text.split('\n')[i] ?? '' }) }),
};
export const commands = {
  executeCommand: async (cmd: string, u?: ReturnType<typeof uri>, pos?: Position) => {
    const doc = u && docs.get(u.path);
    if (!doc) return undefined;
    if (cmd === 'vscode.executeDocumentSymbolProvider')
      return doc.methods.map((m) => ({ name: m.name, kind: SymbolKind.Method, range: range(m.start, m.end), selectionRange: range(m.start, m.start), children: [] }));
    if (cmd === 'vscode.prepareCallHierarchy') {
      const m = doc.methods.find((x) => x.start === pos?.line);
      return m && [{ name: m.name, detail: '', kind: SymbolKind.Method, uri: u, range: range(m.start, m.end), selectionRange: range(m.start, m.start) }];
    }
  },
};
const noop = () => {};
export const ProgressLocation = { Notification: 15, Window: 10 };
export const window = {
  createOutputChannel: () => ({ info: noop, warn: noop, error: noop, trace: noop, show: noop, dispose: noop }),
  withProgress: (_: unknown, task: (progress: unknown, cancel: unknown) => unknown) => task({ report: noop }, { isCancellationRequested: false }),
  showErrorMessage: async () => undefined,
  showInformationMessage: async () => undefined,
};
