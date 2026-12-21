import * as vscode from 'vscode';
import type { CallEdge, MethodNode } from './types';

const cmd = vscode.commands.executeCommand;
export const methodKinds = [vscode.SymbolKind.Method, vscode.SymbolKind.Function, vscode.SymbolKind.Constructor];
const typeKinds = [vscode.SymbolKind.Class, vscode.SymbolKind.Struct];
// Roslyn reports reads of these as outgoing "calls".
const dataKinds = [vscode.SymbolKind.Field, vscode.SymbolKind.Property, vscode.SymbolKind.EnumMember];
const messageCall = /\.(?:Send|Publish)(?:Async)?\s*(?:<[^>]*>)?\s*\(\s*(?:new\s+)?/g;

export const unwrap = (loc: vscode.Location | vscode.LocationLink) =>
  'targetUri' in loc
    ? { uri: loc.targetUri, pos: (loc.targetSelectionRange ?? loc.targetRange).start }
    : { uri: loc.uri, pos: loc.range.start };

export const known = new Map<string, { item: vscode.CallHierarchyItem; node: MethodNode }>();

async function toNode(item: vscode.CallHierarchyItem): Promise<MethodNode> {
  const id = `${item.uri.toString()}#${item.range.start.line}`;
  const cached = known.get(id);
  if (cached) return cached.node;

  const external = !vscode.workspace.getWorkspaceFolder(item.uri);
  let code = '';
  let isInterface = false;
  if (!external) {
    const doc = await vscode.workspace.openTextDocument(item.uri);
    const { start, end } = item.range;
    code = Array.from({ length: end.line - start.line + 1 }, (_, i) => doc.lineAt(start.line + i).text).join('\n');
    const symbols = await cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', item.uri);
    const inInterface = (syms: vscode.DocumentSymbol[] = []): boolean =>
      syms.some((s) => s.range.contains(item.selectionRange) && (s.kind === vscode.SymbolKind.Interface || inInterface(s.children)));
    isInterface = inInterface(symbols);
  }

  // C#: "GetWallet(System.Threading.CancellationToken)" in "Api.Payouts.PayoutsController" → "PayoutsController.GetWallet".
  const type = item.uri.path.endsWith('.cs') ? item.detail?.match(/(\w+)(<.*>)?$/)?.[1] : undefined;
  const name = item.name.replace(/\(.*$/s, '');
  const node: MethodNode = {
    id,
    name: type && type !== name ? `${type}.${name}` : name,
    detail: type ? '' : item.detail ?? '',
    uri: item.uri.toString(),
    range: { start: item.range.start.line, end: item.range.end.line },
    code,
    external,
    isInterface,
  };
  known.set(id, { item, node });
  return node;
}

async function implementations(item: vscode.CallHierarchyItem) {
  const locations = (await cmd<(vscode.Location | vscode.LocationLink)[]>('vscode.executeImplementationProvider', item.uri, item.selectionRange.start)) ?? [];
  const impls: vscode.CallHierarchyItem[] = [];
  for (const loc of locations) {
    const { uri, pos } = unwrap(loc);
    const [impl] = (await cmd<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, pos)) ?? [];
    if (impl) impls.push(impl);
  }
  return impls;
}

/** MediatR-style dispatch: type of the `.Send(x)` argument → classes implementing `*Handler<ThatType>` → their `Handle*` method. */
async function messageHandlers(uri: vscode.Uri, pos: vscode.Position) {
  const [typeLoc] = [
    ...((await cmd<(vscode.Location | vscode.LocationLink)[]>('vscode.executeTypeDefinitionProvider', uri, pos)) ?? []),
    ...((await cmd<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', uri, pos)) ?? []),
  ];
  if (!typeLoc) return [];
  const type = unwrap(typeLoc);
  if (!vscode.workspace.getWorkspaceFolder(type.uri)) return [];
  const typeDoc = await vscode.workspace.openTextDocument(type.uri);
  const word = typeDoc.getWordRangeAtPosition(type.pos);
  if (!word) return [];
  const handlerOf = new RegExp(`Handler\\s*<\\s*${typeDoc.getText(word)}\\b`);

  const handlers: vscode.CallHierarchyItem[] = [];
  for (const ref of (await cmd<vscode.Location[]>('vscode.executeReferenceProvider', type.uri, type.pos)) ?? []) {
    const doc = await vscode.workspace.openTextDocument(ref.uri);
    if (!handlerOf.test(doc.lineAt(ref.range.start.line).text)) continue;
    let handle: vscode.DocumentSymbol | undefined;
    const walk = (syms: vscode.DocumentSymbol[] = []) =>
      syms.forEach((s) => {
        if (!s.range.contains(ref.range.start)) return;
        if (typeKinds.includes(s.kind)) handle = s.children.find((c) => methodKinds.includes(c.kind) && c.name.startsWith('Handle')) ?? handle;
        walk(s.children);
      });
    walk(await cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', ref.uri));
    if (!handle) continue;
    const [item] = (await cmd<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', ref.uri, handle.selectionRange.start)) ?? [];
    if (item) handlers.push(item);
  }
  return handlers;
}

/** Method enclosing `line` (not the method being called on that line). */
export async function methodAt(uri: vscode.Uri, line: number): Promise<MethodNode | undefined> {
  const hit = [...known.values()]
    .map((k) => k.node)
    .filter((n) => n.uri === uri.toString() && n.range.start <= line && line <= n.range.end)
    .sort((a, b) => a.range.end - a.range.start - (b.range.end - b.range.start))[0];
  if (hit) return hit;
  if (!vscode.workspace.getWorkspaceFolder(uri)) return;

  let best: vscode.DocumentSymbol | undefined;
  const walk = (syms: vscode.DocumentSymbol[] = []) =>
    syms.forEach((s) => {
      if (s.range.start.line > line || s.range.end.line < line) return;
      if (methodKinds.includes(s.kind)) best = s;
      walk(s.children);
    });
  walk(await cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', uri));
  if (!best) return;
  const [item] = (await cmd<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, best.selectionRange.start)) ?? [];
  return item && toNode(item);
}

export async function rootAt(uri: vscode.Uri, pos: vscode.Position, enclosing = false) {
  const [item] = enclosing ? [] : ((await cmd<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, pos)) ?? []);
  return item ? toNode(item) : methodAt(uri, pos.line);
}

const fileCache = new Map<string, vscode.Uri | undefined>();

/** Maps a path reported by a debugger or trace (possibly from another machine/container, or relative) to a workspace file. */
export async function localFile(path: string) {
  if (fileCache.has(path)) return fileCache.get(path);
  let uri: vscode.Uri | undefined = vscode.Uri.file(path);
  if (!vscode.workspace.getWorkspaceFolder(uri)) {
    const parts = path.split(/[\\/]/).filter(Boolean);
    const candidates = await vscode.workspace.findFiles(`**/${parts.at(-1)}`, '**/{node_modules,bin,obj,vendor}/**');
    const score = (u: vscode.Uri) => {
      const segs = u.path.split('/');
      let n = 0;
      while (n < parts.length && segs[segs.length - 1 - n] === parts[parts.length - 1 - n]) n++;
      return n;
    };
    uri = candidates.sort((a, b) => score(b) - score(a))[0];
  }
  fileCache.set(path, uri);
  return uri;
}

export async function expand(id: string) {
  if (!known.has(id)) {
    // Node came from a saved flow: rebuild its call hierarchy item from uri#line.
    const at = id.lastIndexOf('#');
    if (at > 0) await methodAt(vscode.Uri.parse(id.slice(0, at)), Number(id.slice(at + 1)));
  }
  const k = known.get(id);
  if (!k) return { nodes: [], edges: [] };
  const { item, node } = k;
  const nodes: MethodNode[] = [];
  const edges: CallEdge[] = [];

  if (node.isInterface) {
    const picks = (await implementations(item)).map((impl) => ({
      label: impl.name,
      description: `${vscode.workspace.asRelativePath(impl.uri)}:${impl.range.start.line + 1}`,
      detail: impl.detail,
      impl,
    }));
    const pick = await vscode.window.showQuickPick(picks, { placeHolder: `Pick an implementation of ${item.name}` });
    if (pick) {
      const target = await toNode(pick.impl);
      nodes.push(target);
      edges.push({ from: id, to: target.id, callSiteLines: [], viaInterface: true });
    }
    return { nodes, edges };
  }

  const calls = (await cmd<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', item)) ?? [];
  for (const call of calls) {
    if (dataKinds.includes(call.to.kind)) continue;
    let target = await toNode(call.to);
    let viaInterface = false;
    if (target.isInterface) {
      const impls = await implementations(call.to);
      if (impls.length === 1) {
        target = await toNode(impls[0]);
        viaInterface = true;
      }
    }
    nodes.push(target);
    edges.push({ from: id, to: target.id, callSiteLines: call.fromRanges.map((r) => r.start.line), viaInterface });
  }

  if (item.uri.path.endsWith('.cs')) {
    // Match across lines: `.Send(` is often followed by the message on the next line.
    for (const m of node.code.matchAll(messageCall)) {
      const before = node.code.slice(0, m.index + m[0].length).split('\n');
      const arg = new vscode.Position(node.range.start + before.length - 1, before.at(-1)!.length);
      const line = node.range.start + node.code.slice(0, m.index).split('\n').length - 1;
      for (const handler of await messageHandlers(item.uri, arg)) {
        const target = await toNode(handler);
        nodes.push(target);
        edges.push({ from: id, to: target.id, callSiteLines: [line], viaMessage: true });
      }
    }
  }
  return { nodes, edges };
}
