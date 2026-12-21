# FlowLens — MVP Implementation Plan

Step-by-step build of the MVP in `PLAN.md` §6. Every milestone ends with a manual check (F5 → Extension Development Host).

## Decisions (closes `PLAN.md` §9 for MVP)

- Layout: `dagre` — simpler, enough for top-down trees.
- Code view: plain `<pre>` with line numbers. No Monaco, no syntax highlighting yet.
- Interface with many implementations: VS Code QuickPick instead of an in-diagram picker (less UI to build).
- Name stays FlowLens. Ship as private `.vsix` until MVP is done.
- Min VS Code `1.90` (needs `debug.activeStackItem`).
- No test framework for MVP: manual checklist on `samples/go-bank` + MemoChain.

## File Layout

```
package.json            # manifest, command, context menu
tsconfig.json
esbuild.mjs             # 2 bundles: dist/extension.js (node), dist/webview.js (browser)
src/types.ts            # MethodNode, CallEdge, Message union (shared by both sides)
src/extension.ts        # command, webview panel, messages, breakpoints, debug watcher
src/graph.ts            # call hierarchy, interface resolution, node building
webview/main.tsx        # React Flow app, dagre layout, messages, method box UI
webview/style.css       # node styles using VS Code theme variables
.vscode/launch.json     # F5 configs: go-bank and MemoChain
samples/go-bank/        # tiny Go API for testing
```

Status: all 6 milestones implemented in code. Remaining: run the manual checks below.

Data model additions to `PLAN.md` §5: `MethodNode.external: boolean` (outside workspace) and `MethodNode.isInterface: boolean`.

## Milestone 1 — Skeleton (~1 day)

1. Deps: `react react-dom @xyflow/react @dagrejs/dagre`; dev: `typescript esbuild @types/vscode @types/react @types/react-dom`.
2. `package.json`: `engines.vscode ^1.90`, command `flowlens.showFlow`, `editor/context` menu when `editorLangId == go || editorLangId == csharp`.
3. `esbuild.mjs`: extension (`platform: node`, `format: cjs`, `external: ['vscode']`) + webview (`platform: browser`, `format: iife`), `--watch` flag.
4. `extension.ts`: command opens a `WebviewPanel` (`enableScripts`, `retainContextWhenHidden`, `localResourceRoots: [dist]`), loads `dist/webview.js` via `asWebviewUri` + CSP nonce.
5. `main.tsx`: 3 hardcoded nodes + 2 edges, laid out with dagre (`rankdir: TB`).
6. `.vscode/launch.json` with `preLaunchTask: npm: build` so F5 builds and launches.
7. `samples/go-bank`:
   - `main.go` — HTTP handlers for login / transfer.
   - `auth.go` — `Login`.
   - `transfer.go` — `TransferService.Transfer` using an `AccountRepo` interface with 2 impls (memory + fake sql) to test the picker.
   - `audit.go` — `Audit`.
   - `transfer_test.go` — to run under the debugger.

✅ Check: right-click in a `.go` file → "FlowLens: Show Flow From Here" → panel shows the hardcoded graph.

## Milestone 2 — Call Graph (~2 days)

1. **Spike first (half a day):** throwaway command that logs `vscode.prepareCallHierarchy` + `vscode.provideOutgoingCalls` on go-bank and MemoChain. C# needs `ms-dotnettools.csharp` v2.140+. Quick manual check: `Shift+Alt+H` on a method → toggle to outgoing calls.
2. `graph.ts`:
   - `rootAt(uri, pos)` → `prepareCallHierarchy` → first item → `MethodNode`.
   - `expand(id)` → `provideOutgoingCalls(item)` → new nodes + edges (`callSiteLines` from `fromRanges`).
   - Keep `Map<id, CallHierarchyItem>` in the extension (items can't be sent to the webview).
   - `id = uri + '#' + item.range.start.line`; node already known → add edge only.
3. `extension.ts`: command uses the active editor cursor → `graph:init`; `node:expand` → `graph:add`.
4. `main.tsx`: expand button → `node:expand`; merge `graph:add` into state; re-run dagre on the whole graph.

✅ Check: from the go-bank transfer handler, expand 3 levels.

## Milestone 3 — Filtering + Interfaces (~1–2 days)

1. Workspace filter: set `external = !workspace.getWorkspaceFolder(uri)`. Webview hides external nodes by default; toolbar toggle shows them greyed and non-expandable. (Filter lives in the webview, no extra message.)
2. Interface detection: `vscode.executeDocumentSymbolProvider(target uri)` → if the symbol containing the target has `SymbolKind.Interface` → interface call.
   - Don't use the implementation provider to detect: gopls also returns interfaces for concrete methods.
3. Resolve: `vscode.executeImplementationProvider(uri, selectionRange.start)` → `prepareCallHierarchy` on each result.
   - 1 impl → edge straight to it, `viaInterface: true` (dashed).
   - Many → add the interface node (`isInterface: true`); expanding it opens a QuickPick of impls → picked one gets added with a dashed edge.

✅ Check: `Transfer` → `AccountRepo.Debit` shows a picker with 2 impls; stdlib calls hidden until toggled.

## Milestone 4 — Code + Breakpoints (~2 days)

1. `code` = `openTextDocument(uri).getText(item.range)`. Lines numbered from `range.start + 1`. Node width fixed (~420px), height capped (~340px) with scroll so dagre gets stable sizes.
2. Click a line number → `breakpoint:toggle {uri, line}` → existing `SourceBreakpoint` at uri+line → `removeBreakpoints`, else `addBreakpoints([new SourceBreakpoint(new Location(uri, new Position(line, 0)))])`.
3. `debug.onDidChangeBreakpoints` + on panel open → `breakpoints:update` with all `{uri, line}`; webview draws red dots.
4. Double-click a node → `node:open` → `showTextDocument(uri, { selection: range })`.
5. Tint call-site lines (`callSiteLines`) so you can see where each arrow starts.

✅ Check: breakpoint dot in diagram ⇄ dot in editor gutter, both directions.

## Milestone 5 — Live Debug (~2 days)

1. Listen to `debug.onDidChangeActiveStackItem`; item has `session` + `threadId` → `session.customRequest('stackTrace', { threadId })`.
2. Map each frame `{ source.path, line }` to the node whose uri matches and range contains the line. DAP lines are 1-based → use `line - 1`.
3. Frame with no node but inside workspace → `prepareCallHierarchy` there → add node; add missing edge from caller frame (`i+1`) to callee (`i`) → `graph:add`.
4. Send `debug:stack` (ordered node ids). Webview: top node glows, edges between consecutive frames animated + colored, `setCenter` on the paused node.
5. `activeStackItem` undefined or `onDidTerminateDebugSession` → `debug:clear`.

✅ Check: go-bank test under Delve and a MemoChain test under the C# debugger — breakpoint set from the diagram hits, path glows.

## Milestone 6 — Polish + Ship (~1–2 days)

1. Collapse a node → hide its subtree (webview only).
2. 50+ nodes: `React.memo` on `MethodNode`, `nodeTypes` defined outside components, `onlyRenderVisibleElements`.
3. No call hierarchy result → `showWarningMessage` telling user to install C# Dev Kit / Go extension.
4. Theme with VS Code CSS variables (`--vscode-editor-background`, etc.).
5. Run the "MVP done when" checklist from `PLAN.md` §6; `vsce package` → `.vsix`.

## Known MVP Limits

- Node ids use line numbers → editing files while the diagram is open can make it stale. Reopen to refresh.
- Only the paused thread / goroutine is shown.

**Total: ~2 weeks.**
