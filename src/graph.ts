import * as vscode from 'vscode';
import { findEntryPoints, resolveEntry, type EntryPoint } from './entrypoints';
import type { CallEdge, MethodNode } from './types';

const cmd = vscode.commands.executeCommand;
export const methodKinds = [vscode.SymbolKind.Method, vscode.SymbolKind.Function, vscode.SymbolKind.Constructor];
const typeKinds = [vscode.SymbolKind.Class, vscode.SymbolKind.Struct];
// Roslyn reports reads of these as outgoing "calls".
const dataKinds = [vscode.SymbolKind.Field, vscode.SymbolKind.Property, vscode.SymbolKind.EnumMember];
const messageCall = /\.(?:Send|Publish)(?:Async)?\s*(?:<[^>]*>)?\s*\(\s*(?:new\s+)?/g;
const eventInvoke = /(\w+)\s*(?:\?\.\s*Invoke|\.OnNext)\s*\(/g;
const httpCall =
  /(?:\b(?:fetch|axios)\s*\(\s*|\.(Get|Post|Put|Delete|Patch)(?:FromJson|AsJson|String|ByteArray|Stream)?(?:Async)?\s*(?:<[^>]*>)?\s*\(\s*)[$@f]?["'`]((?:https?:\/\/[^/"'`]+)?\/[^"'`\s?]*)["'`]/gi;

export const unwrap = (loc: vscode.Location | vscode.LocationLink) =>
  'targetUri' in loc
    ? { uri: loc.targetUri, pos: (loc.targetSelectionRange ?? loc.targetRange).start }
    : { uri: loc.uri, pos: loc.range.start };

export const known = new Map<string, { item: vscode.CallHierarchyItem; node: MethodNode; pipelined?: boolean }>();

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
    isInterface = inInterface(symbols) || /\babstract\b/.test(doc.lineAt(item.selectionRange.start.line).text);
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

/** Call hierarchy when the language server has it; otherwise a box from document symbols (Cursor's C# tools). */
async function hierarchyItem(uri: vscode.Uri, pos: vscode.Position) {
  let item: vscode.CallHierarchyItem | undefined;
  try {
    [item] = (await cmd<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, pos)) ?? [];
  } catch {
    item = undefined;
  }
  if (item) return item;
  let best: vscode.DocumentSymbol | undefined;
  const walk = (syms: vscode.DocumentSymbol[] = []) =>
    syms.forEach((s) => {
      if (s.range.start.line > pos.line || s.range.end.line < pos.line) return;
      if (methodKinds.includes(s.kind)) best = s;
      walk(s.children);
    });
  walk(await cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', uri));
  return best && new vscode.CallHierarchyItem(best.kind, best.name, '', uri, best.range, best.selectionRange);
}

async function implementations(item: vscode.CallHierarchyItem) {
  const locations = (await cmd<(vscode.Location | vscode.LocationLink)[]>('vscode.executeImplementationProvider', item.uri, item.selectionRange.start)) ?? [];
  const impls: vscode.CallHierarchyItem[] = [];
  for (const loc of locations) {
    const { uri, pos } = unwrap(loc);
    const impl = await hierarchyItem(uri, pos);
    if (impl) impls.push(impl);
  }
  return impls;
}

/** MediatR / MassTransit / NServiceBus dispatch: `.Send(x)` or `.Publish(x)` → matching `*Handler<T>` or `*Consumer<T>`. */
async function messageHandlers(uri: vscode.Uri, pos: vscode.Position, entries: EntryPoint[]) {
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
  const typeName = typeDoc.getText(word);
  const handlerOf = new RegExp(`(?:Handler|Consumer|HandleMessages)\\s*<\\s*${typeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);

  const handlers: MethodNode[] = [];
  for (const ref of (await cmd<vscode.Location[]>('vscode.executeReferenceProvider', type.uri, type.pos)) ?? []) {
    const doc = await vscode.workspace.openTextDocument(ref.uri);
    if (!handlerOf.test(doc.lineAt(ref.range.start.line).text)) continue;
    let handle: vscode.DocumentSymbol | undefined;
    const walk = (syms: vscode.DocumentSymbol[] = []) =>
      syms.forEach((s) => {
        if (!s.range.contains(ref.range.start)) return;
        if (typeKinds.includes(s.kind))
          handle = s.children.find((c) => methodKinds.includes(c.kind) && /^(Handle|Consume)/.test(c.name)) ?? handle;
        walk(s.children);
      });
    walk(await cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', ref.uri));
    if (!handle) continue;
    const item = await hierarchyItem(ref.uri, handle.selectionRange.start);
    if (item) handlers.push(await toNode(item));
  }
  // Cross-service fallback: separate solutions may each define their own message DTO with the same name.
  if (!handlers.length) {
    for (const e of entries.filter((x) => x.label === `QUEUE ${typeName}`)) {
      const node = await resolveEntry(e);
      if (node) handlers.push(node);
    }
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
  const item = await hierarchyItem(uri, best.selectionRange.start);
  return item && toNode(item);
}

export async function rootAt(uri: vscode.Uri, pos: vscode.Position, enclosing = false) {
  const item = enclosing ? undefined : await hierarchyItem(uri, pos);
  return item ? toNode(item) : methodAt(uri, pos.line);
}

// "PayoutsController.GetWallet", "GetWallet(CancellationToken)", "(*API).Login" → "GetWallet" / "Login"
const baseName = (s: string) => s.match(/(\w+)(?:<[^>]*>)?\s*(?:\([^()]*\))?$/)?.[1] ?? s;

/** Finds boxes again by method name after their file changed (closest match to the old line). Unfound boxes are left out. */
export async function relocate(nodes: MethodNode[]) {
  metaCache = undefined;
  const moved: { from: string; node: MethodNode }[] = [];
  for (const uri of new Set(nodes.filter((n) => n.uri && !n.spanOnly).map((n) => n.uri))) {
    const u = vscode.Uri.parse(uri);
    for (const [id, k] of known) if (k.node.uri === uri) known.delete(id);
    const methods: vscode.DocumentSymbol[] = [];
    const walk = (syms: vscode.DocumentSymbol[] = []) =>
      syms.forEach((s) => {
        if (methodKinds.includes(s.kind)) methods.push(s);
        walk(s.children);
      });
    walk(await Promise.resolve(cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', u)).catch(() => []));
    for (const n of nodes.filter((x) => x.uri === uri)) {
      const dist = (s: vscode.DocumentSymbol) => Math.abs(s.range.start.line - n.range.start);
      const best = methods.filter((s) => baseName(s.name) === baseName(n.name)).sort((a, b) => dist(a) - dist(b))[0];
      const item = best && (await hierarchyItem(u, best.selectionRange.start));
      if (item) moved.push({ from: n.id, node: { ...(await toNode(item)), pipeline: n.pipeline, timing: n.timing } });
    }
  }
  return moved;
}

const fileCache = new Map<string, vscode.Uri | undefined>();

/** Maps a path reported by a debugger or trace (possibly from another machine/container, or relative) to a workspace file. */
export async function localFile(path: string) {
  if (fileCache.has(path)) return fileCache.get(path);
  let uri: vscode.Uri | undefined = vscode.Uri.file(path);
  if (!vscode.workspace.getWorkspaceFolder(uri)) {
    const parts = path.split(/[\\/]/).filter(Boolean);
    const leaf = parts.at(-1);
    if (!leaf || /[*?[\]{}]/.test(leaf)) uri = undefined;
    else {
      const candidates = await vscode.workspace.findFiles(`**/${leaf}`, '**/{node_modules,bin,obj,vendor}/**');
      const score = (u: vscode.Uri) => {
        const segs = u.path.split('/');
        let n = 0;
        while (n < parts.length && segs[segs.length - 1 - n] === parts[parts.length - 1 - n]) n++;
        return n;
      };
      uri = candidates.sort((a, b) => score(b) - score(a))[0];
    }
  }
  if (fileCache.size >= 2000) fileCache.clear();
  fileCache.set(path, uri);
  return uri;
}

const typeOf = (it: vscode.CallHierarchyItem) => it.detail?.match(/(\w+)(<.*>)?$/)?.[1] ?? '';

type Meta = {
  at: number;
  entries: EntryPoint[];
  di: Map<string, Set<string>>;
  classes: Map<string, vscode.Uri>;
  behaviors: Map<string, MethodNode[]>;
  middleware: Map<string, MethodNode[]>;
};
let metaCache: Meta | undefined;

/** Scans DI registrations, middleware (`app.Use*`), MediatR behaviors and entry points (cached 5s). */
async function workspaceMeta(): Promise<Meta> {
  if (metaCache && Date.now() - metaCache.at < 5000) return metaCache;
  const entries = await findEntryPoints();
  const di = new Map<string, Set<string>>();
  const classes = new Map<string, vscode.Uri>();
  const behaviors = new Map<string, MethodNode[]>();
  const middleware = new Map<string, MethodNode[]>();
  const csFiles = await vscode.workspace.findFiles('**/*.cs', '**/{bin,obj,node_modules}/**');
  const startups: [vscode.Uri, string[]][] = [];
  const behaviorUris: vscode.Uri[] = [];

  for (const u of csFiles) {
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(u));
    for (const c of text.matchAll(/\bclass\s+(\w+)/g)) classes.set(c[1], u);
    for (const r of text.matchAll(
      /\bAdd(?:Scoped|Singleton|Transient)(?:<\s*(\w+)(?:<[^>]*>)?\s*,\s*(\w+)|\(\s*typeof\(\s*(\w+)(?:<[^>]*>)?\s*\)\s*,\s*typeof\(\s*(\w+))/g,
    )) {
      const [iface, impl] = [r[1] ?? r[3], r[2] ?? r[4]];
      if (!di.has(iface)) di.set(iface, new Set());
      di.get(iface)!.add(impl);
    }
    if (/:\s*[^{]*\bIPipelineBehavior\s*</.test(text) && !/\bclass\s+FlowLensBehavior\b/.test(text)) behaviorUris.push(u);
    if (/\/(Program|Startup)\.cs$/i.test(u.path)) startups.push([u, text.split('\n')]);
  }

  const methodIn = async (u: vscode.Uri, pattern: RegExp) => {
    let found: vscode.DocumentSymbol | undefined;
    const walk = (syms: vscode.DocumentSymbol[] = []) =>
      syms.forEach((s) => {
        if (methodKinds.includes(s.kind) && pattern.test(s.name)) found ??= s;
        walk(s.children);
      });
    walk(await cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', u));
    const item = found && (await hierarchyItem(u, found.selectionRange.start));
    return item && ({ ...(await toNode(item)), pipeline: true } as MethodNode);
  };

  for (const u of behaviorUris) {
    const folder = vscode.workspace.getWorkspaceFolder(u)?.uri.toString() ?? '';
    const node = await methodIn(u, /^Handle\b/);
    if (node) behaviors.set(folder, [...(behaviors.get(folder) ?? []), node]);
  }
  for (const [u, lines] of startups) {
    const folder = vscode.workspace.getWorkspaceFolder(u)?.uri.toString() ?? '';
    const list = middleware.get(folder) ?? [];
    for (const [i, line] of lines.entries()) {
      const m = line.match(/\bapp\.Use(\w+)(?:<\s*(\w+)\s*>)?\s*\(/);
      if (!m || /^(Swagger\w*|DeveloperExceptionPage|HttpsRedirection|StaticFiles|Routing|Endpoints)$/.test(m[1])) continue;
      const custom = m[1] === 'Middleware' && m[2] && classes.get(m[2]) ? await methodIn(classes.get(m[2])!, /^Invoke/) : undefined;
      list.push(
        custom ?? {
          id: `${u.toString()}#${i}`,
          name: `Use${m[2] ?? m[1]}`,
          detail: 'middleware',
          uri: u.toString(),
          range: { start: i, end: i },
          code: line.trim(),
          external: false,
          isInterface: false,
          pipeline: true,
        },
      );
    }
    if (list.length) middleware.set(folder, list);
  }
  return (metaCache = { at: Date.now(), entries, di, classes, behaviors, middleware });
}

const skipCall = /^(if|for|foreach|while|switch|catch|lock|using|nameof|typeof|sizeof|default|return|await|new)$/;

/** When the language server has no outgoing calls, follow `Name(` through Go to Definition. */
async function callsFromCode(item: vscode.CallHierarchyItem, node: MethodNode) {
  const calls: vscode.CallHierarchyOutgoingCall[] = [];
  for (const m of node.code.matchAll(/\b([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/g)) {
    if (skipCall.test(m[1])) continue;
    const before = node.code.slice(0, m.index! + m[1].length).split('\n');
    const pos = new vscode.Position(node.range.start + before.length - 1, Math.max(0, before.at(-1)!.length - 1));
    let def: vscode.Location | vscode.LocationLink | undefined;
    try {
      [def] = (await cmd<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', item.uri, pos)) ?? [];
    } catch {
      continue;
    }
    if (!def) continue;
    const at = unwrap(def);
    const target = await methodAt(at.uri, at.pos.line);
    const to = target && known.get(target.id)?.item;
    if (to && target.id !== node.id) calls.push({ to, fromRanges: [new vscode.Range(pos, pos)] });
  }
  return calls;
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
  const ws = await workspaceMeta();
  const folder = vscode.workspace.getWorkspaceFolder(item.uri)?.uri.toString() ?? '';
  const nodes: MethodNode[] = [];
  const edges: CallEdge[] = [];

  if (node.isInterface) {
    const bound = ws.di.get(typeOf(item));
    const picks = (await implementations(item))
      .map((impl) => ({
        label: impl.name,
        description: `${vscode.workspace.asRelativePath(impl.uri)}:${impl.range.start.line + 1}${bound?.has(typeOf(impl)) ? ' · DI registered' : ''}`,
        detail: impl.detail,
        di: bound?.has(typeOf(impl)) ? 0 : 1,
        impl,
      }))
      .sort((a, b) => a.di - b.di);
    const pick = await vscode.window.showQuickPick(picks, { placeHolder: `Pick an implementation of ${item.name}` });
    if (pick) {
      const target = await toNode(pick.impl);
      nodes.push(target);
      edges.push({ from: id, to: target.id, callSiteLines: [], viaInterface: true });
    }
    return { nodes, edges };
  }

  // Attach HTTP middleware + filter attributes ahead of controller/hub entry points (shown when "Pipeline" is toggled on).
  if (!k.pipelined && /(Controller|Hub)\./.test(node.name)) {
    k.pipelined = true;
    const doc = await vscode.workspace.openTextDocument(item.uri);
    const attrs: MethodNode[] = [];
    for (let i = Math.max(0, node.range.start - 6); i < node.range.start; i++) {
      const line = doc.lineAt(i).text.trim();
      const a = line.match(/^\[(Authorize[^\]]*|AllowAnonymous|\w*Filter[^\]]*|RateLimit[^\]]*)\]/);
      if (!a) continue;
      const filterCls = a[1].match(/typeof\(\s*(\w+)\s*\)/)?.[1];
      const filterUri = filterCls && ws.classes.get(filterCls);
      let resolved: MethodNode | undefined;
      if (filterUri) {
        const syms = (await cmd<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', filterUri)) ?? [];
        const fn = syms.flatMap((s) => [s, ...s.children]).find((s) => methodKinds.includes(s.kind) && /^(On\w+|Invoke)/.test(s.name));
        const hi = fn && (await hierarchyItem(filterUri, fn.selectionRange.start));
        if (hi) resolved = { ...(await toNode(hi)), pipeline: true };
      }
      attrs.push(
        resolved ?? {
          id: `${item.uri.toString()}#${i}`,
          name: `[${a[1].split('(')[0]}]`,
          detail: 'filter',
          uri: item.uri.toString(),
          range: { start: i, end: i },
          code: line,
          external: false,
          isInterface: false,
          pipeline: true,
        },
      );
    }
    const chain = [...(ws.middleware.get(folder) ?? []), ...attrs];
    nodes.push(...chain);
    [...chain.map((n) => n.id), id].slice(0, -1).forEach((from, idx) =>
      edges.push({ from, to: idx + 1 < chain.length ? chain[idx + 1].id : id, callSiteLines: [] }),
    );
  }

  let calls: vscode.CallHierarchyOutgoingCall[] = [];
  try {
    calls = (await cmd<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', item)) ?? [];
  } catch {
    calls = []; // Cursor's C# tools reject a box that did not come from call hierarchy
  }
  if (!calls.length) calls = await callsFromCode(item, node);
  for (const call of calls) {
    if (dataKinds.includes(call.to.kind)) continue;
    let target = await toNode(call.to);
    let viaInterface = false;
    if (target.isInterface || /\bvirtual\b/.test(target.code.split('\n')[0] ?? '')) {
      const impls = await implementations(call.to);
      const bound = ws.di.get(typeOf(call.to));
      const diHits = bound ? impls.filter((x) => bound.has(typeOf(x))) : [];
      const chosen = impls.length === 1 ? impls[0] : diHits.length === 1 ? diHits[0] : undefined;
      if (chosen) {
        target = await toNode(chosen);
        viaInterface = true;
      } else if (impls.length > 1) {
        target = { ...target, isInterface: true };
        known.set(target.id, { item: call.to, node: target });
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
      const behaviors = /\.Send/.test(m[0]) ? (ws.behaviors.get(folder) ?? []) : [];
      for (const target of await messageHandlers(item.uri, arg, ws.entries)) {
        nodes.push(target, ...behaviors);
        edges.push({ from: id, to: target.id, callSiteLines: [line], viaMessage: true, bypassPipeline: behaviors.length > 0 });
        if (behaviors.length) {
          const chain = [id, ...behaviors.map((b) => b.id), target.id];
          chain.slice(0, -1).forEach((from, idx) =>
            edges.push({ from, to: chain[idx + 1], callSiteLines: idx === 0 ? [line] : [], viaMessage: true }),
          );
        }
      }
    }
    // C# events / Rx: `Something?.Invoke(...)` or `subject.OnNext(...)` → methods subscribed with `+= Handler` or `.Subscribe(Handler)`.
    for (const m of node.code.matchAll(eventInvoke)) {
      const before = node.code.slice(0, m.index).split('\n');
      const pos = new vscode.Position(node.range.start + before.length - 1, before.at(-1)!.length);
      const [evDef] = (await cmd<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', item.uri, pos)) ?? [];
      const ev = evDef ? unwrap(evDef) : { uri: item.uri, pos };
      for (const ref of (await cmd<vscode.Location[]>('vscode.executeReferenceProvider', ev.uri, ev.pos)) ?? []) {
        const refDoc = await vscode.workspace.openTextDocument(ref.uri);
        const text = refDoc.lineAt(ref.range.start.line).text;
        const sub = text.match(/(?:\+=|\.Subscribe\s*\()\s*(?:new\s+[\w<>]+\s*\(\s*)?([\w.]+)(?![\w.]|\s*=>)/);
        if (!sub) continue;
        const col = text.indexOf(sub[1], sub.index!) + sub[1].lastIndexOf('.') + 1;
        const target = await rootAt(ref.uri, new vscode.Position(ref.range.start.line, col));
        if (target && target.id !== id) {
          nodes.push(target);
          edges.push({ from: id, to: target.id, callSiteLines: [pos.line], viaMessage: true });
        }
      }
    }
  }

  // Cross-service HTTP calls: match client URL strings against entry points in any open workspace folder.
  for (const m of node.code.matchAll(httpCall)) {
    const verb = (m[1] ?? '').toUpperCase();
    const callSegs = m[2].replace(/^https?:\/\/[^/]+/, '').split('/').filter(Boolean);
    if (!callSegs.length) continue;
    const line = node.range.start + node.code.slice(0, m.index).split('\n').length - 1;
    const isParam = (s: string) => /^(\{.*\}|\$\{.*\}|:.*|\*)$/.test(s);
    for (const ep of ws.entries) {
      const parsed = ep.label.match(/^(?:(GET|POST|PUT|DELETE|PATCH) )?(\/.*)$/);
      if (!parsed || (verb && parsed[1] && verb !== parsed[1])) continue;
      const epSegs = parsed[2].split('/').filter(Boolean);
      if (epSegs.length !== callSegs.length) continue;
      if (!epSegs.every((s, i) => s.toLowerCase() === callSegs[i].toLowerCase() || isParam(s) || isParam(callSegs[i]))) continue;
      const target = await resolveEntry(ep);
      if (target && target.id !== id) {
        nodes.push(target);
        edges.push({ from: id, to: target.id, callSiteLines: [line], viaHttp: true });
      }
    }
  }
  return { nodes, edges };
}
