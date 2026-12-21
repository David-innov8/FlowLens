import * as vscode from 'vscode';
import type { CallEdge, MethodNode } from './types';

const cmd = vscode.commands.executeCommand;
const methodKinds = [vscode.SymbolKind.Method, vscode.SymbolKind.Function, vscode.SymbolKind.Constructor];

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

  const node: MethodNode = {
    id,
    name: item.name,
    detail: item.detail ?? '',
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
    const [uri, range] = 'targetUri' in loc ? [loc.targetUri, loc.targetSelectionRange ?? loc.targetRange] : [loc.uri, loc.range];
    const [impl] = (await cmd<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, range.start)) ?? [];
    if (impl) impls.push(impl);
  }
  return impls;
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

export async function rootAt(uri: vscode.Uri, pos: vscode.Position) {
  known.clear();
  const [item] = (await cmd<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, pos)) ?? [];
  return item ? toNode(item) : methodAt(uri, pos.line);
}

export async function expand(id: string) {
  const { item, node } = known.get(id)!;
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
  return { nodes, edges };
}
