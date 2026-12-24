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

## Post-MVP — Entry Points + Message Linking

1. `src/entrypoints.ts` + command **FlowLens: Show Entry Points**: text scan of `*.cs` / `*.go` → QuickPick → opens flow.
   - C#: `[HttpGet/Post/...]` (+ class `[Route]` prefix), `app.MapGet/Post/...(route, handler)`, gRPC `override ... ServerCallContext`.
   - Go: `.HandleFunc/Handle/Get/POST/...("/route", handler)`.
   - Handler is a method name → definition provider; inline lambda → enclosing method.
2. MediatR linking in `graph.ts` `expand()` (C# only): `.Send(x)` / `.Publish(x)` → type of `x` → references with `*Handler<ThatType>` → class's `Handle*` method. Dotted edge labelled "message".
3. `samples/dotnet-bank`: ASP.NET + MediatR 12 (controller, minimal API, 1 request handler, 2 notification handlers).

✅ Check: in dotnet-bank, Show Entry Points → `POST /api/Transfers` → `Create` → message → `TransferMoneyHandler.Handle` → message → `AuditOnTransfer` + `EmailOnTransfer`.

## Post-MVP 2 — Recording, Threads, Sharing, AI, Languages, Remote

1. **Recording** — `src/otlp.ts` (OTLP/HTTP receiver on `localhost:4318`, protobuf + JSON, no deps) and `src/recording.ts` (span → method).
   - Commands: Start Recording / Stop Recording / Show Recorded Request. Status bar shows request count.
   - Span → method: `code.filepath` + `code.lineno` → `code.function` (+ namespace) via workspace symbols → `http.route` via entry points → otherwise a dashed "span only" box (DB, outgoing HTTP).
   - App setup: OTLP over HTTP to `http://localhost:4318`. .NET/Python: `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`. Go `otlptracehttp`, Node and Java agent use this by default.
   - `samples/dotnet-bank` is instrumented; `Tracing.Trace()` adds `code.*` attributes for exact mapping.
2. **All threads** — on pause, `threads` + `stackTrace` for up to 50 threads/goroutines; only those with workspace frames are shown, one colour each, focused thread first. Legend + "All threads" toggle.
3. **Save / export / share** — toolbar: Save (`.flowlens.json`, workspace-relative paths so teammates can open it), Mermaid (clipboard), PNG. Command: Open Saved Flow. Saved boxes can still be expanded.
4. **AI** — toolbar: Explain / Ask… Sends Mermaid + code of visible boxes to `vscode.lm` (Copilot etc.); answer opens as Markdown. No model available (e.g. Cursor) → prompt copied to clipboard.
5. **Languages** — right-click menu for C#, Go, TS/JS, Python, Java, Kotlin, Rust (any language server with call hierarchy). Entry points: Express, Flask/FastAPI, Spring added.
6. **Remote / attach** — debugger and trace paths that aren't in the workspace (containers, other machines) are matched to local files by longest path suffix. Sample attach configs in `samples/*/.vscode/launch.json`.

Tested here: OTLP decoding against the real .NET exporter, entry point scanning (all languages), webview (threads, timings, save/Mermaid/AI messages, PNG). Not tested: anything needing a language server or debugger (none installed).

## Post-MVP 3 — Other Editors

All hosts reuse the same diagram bundle (`dist/webview.js` + `webview.css`). `webview/host.html` stands in for VS Code: theme colours + a message bridge (WebView2 `chrome.webview` or JetBrains `flowlensSend`).

| Editor | Where | Code source | Build | Status |
|---|---|---|---|---|
| Cursor, Windsurf, VSCodium | Open VSX | same extension | `npm run package` → `.vsix`; `npx ovsx create-namespace frenzy -p <token>` once, then `npm run publish:ovsx -- -p <token>` | packaged, not published (needs your token from open-vsx.org) |
| Visual Studio 2022/2026 (Windows) | `editors/visualstudio` | Roslyn (`VisualStudioWorkspace`), DTE debugger | Windows: open the `.csproj` in VS, F5 (experimental instance) or build for `.vsix` | compiles on macOS; not run |
| JetBrains IDEs | `editors/jetbrains` | PSI references + `DefinitionsScopedSearch`, XDebugger | JDK 21 + Gradle: `gradle buildPlugin` (zip) / `gradle runIde` | written; not compiled |

- Visual Studio: C# only. Show Flow (editor right-click), Open Saved Flow (Tools), breakpoints (polled every 1s), all-thread stacks, MediatR, save/Mermaid/PNG. AI = prompt to clipboard. No entry points / recording yet.
- JetBrains: any language whose plugin builds PSI (Java, Kotlin, Go, Python, JS/TS, Rust). Functions are detected by PSI class name. Rider C# is **not** supported (C# lives in Rider's .NET backend). AI = prompt to clipboard. No entry points / recording yet.
- Saved `.flowlens.json` files use project-relative paths in every editor, so they open across editors.

## Testing-ground feedback (real backend, 206 endpoints)

Fixed:
- Field/property/enum reads no longer show as call boxes; MediatR `Send(` split across lines now links.
- Inline `Program.cs` routes open the route with a clear message.
- Short C# box names (`PayoutsController.GetWallet`).
- Threads sharing a box show one coloured dot per thread.
- Recording lists/counts only real HTTP requests; one box per SQL query with the SQL inside; `Copy .NET Recording Setup` (OTel + MediatR span behavior, compile-checked).
- "Auto" theme follows the editor in VS Code.
- `▶ Flow` CodeLens, SignalR hub entry points, "Find <language> extension" button, getting-started walkthrough.

Open tickets:
- Inline `Program.cs` route lambdas as real boxes.
- Recording: fill handler/service boxes from code when the app has no handler spans.
- Breakpoint in a lambda after `await` (GetAllCategoriesQueryHandler) never showed a pause — investigate.
- Verify debugging in Cursor (Microsoft C# debugger is VS Code-only).
- Publish to Open VSX + VS Code Marketplace (needs tokens).
- Measure panel smoothness at ~200 boxes.

## Post-MVP 4 — Data safety, health, big codebases

- Trace buffer: last 100 requests + 50 other traces (health checks/jobs), kept apart. Stop Recording wipes everything.
- Redaction on receive (default on): SQL literals and long numbers, query-string values, secret-looking attribute names.
- `flowlens.ai.enabled` hides Explain/Ask and blocks sending code.
- Saving a file re-finds its boxes by method name (new lines + code, ids renamed in the webview); saved flows do the same on open and list boxes that are gone.
- Output channel `FlowLens` (`FlowLens: Show Log`): expands with timings, entry points, recording, errors.
- `npm test`: OTLP protobuf/JSON decoding, request filter, redaction, receiver eviction, entry-point scan, Mermaid. GitHub Actions: typecheck + test + `.vsix` artifact; tag `v*` → GitHub Release; extension offers newer releases.
- Recording setup for Go (`otelhttp` + `flowSpan` with `code.filepath`/`code.lineno`; not compile-checked, no Go toolchain here) and Node.js (zero-code auto-instrumentation; verified with Express → 4 spans, route mapped).
- Webview: search box (dims non-matches, Enter cycles), keyboard navigation, Okabe–Ito thread colours with thread numbers.
- Events: Rx `subject.OnNext(...)` → `.Subscribe(Handler)` in addition to `?.Invoke` → `+=`.

## Post-MVP 5 — Test requests and slow spots

- `traceFlow(runs, baseline)`: averages runs; own time per box (minus child spans) → `heat`; ⚠ for the same span ≥3× in one run (N+1) and outgoing HTTP siblings that never overlap.
- `FlowLens: Send Test Request`: pick endpoint → base URL (launchSettings.json guess, localhost only) → route values → example JSON body from the C# record/class → 1/10/50×. Each call carries its own `traceparent`, so its recording is found exactly (verified on dotnet-bank: 3 of 3). 401/403 → asks once for a token (SecretStorage).
- `Replay Last Test Request`: same call, `(+/− ms)` vs the previous run per box name.
- Show Recorded Request: "average of N runs" per endpoint.
- `.NET in-memory test` snippet: `WebApplicationFactory` + `IPolicyEvaluator` that allows everyone. Verified: 10× 200 on an `[Authorize(Roles = "Admin")]` endpoint (500 without it), recordings arrive. Package must match the .NET version (`--version "10.*"`).
- Redaction now also covers emails/long numbers in `url.path` and span names, and `user.*`/`email`/`phone` attributes.

## Post-MVP 6 — Usable on big codebases, run and watch

- Compact boxes (header only); code per box via `{}`/Enter, all via `Code`, always on paused frames. First view never below 50% zoom.
- Max 8 calls per box (by heat, else code order) + “+N more (Class (n) · …)”; `Hide noise` (built-in patterns + `flowlens.hideCalls`; never root/pinned).
- `Focus` (path to selected box + its calls), breadcrumbs, `Tree` sidebar (DFS ignoring the limit; click → reveal + centre), TB/LR toggle (stored), arrow keys follow the layout.
- Run bar in the webview: `run:target` (after a test request, or when the root is an HTTP endpoint in the same file) → `request:run`; localhost check moved into `run()`; `run:result` with status summary + first 4000 chars of the response.
- OTLP span status (protobuf field 15, JSON `status`) + `exception` events → `Span.error` (redacted). `traceFlow` adds `error` ("2 of 10 runs failed: …"), `stats` (avg/min/max per call) and URL as code of outgoing HTTP boxes.
- `timeline` (median run, ms from start) → player: rAF, 1× ≈ 5 s, short steps stay lit ≥4% of the run, edges into busy boxes animate, view follows the newest busy box. Saved with the flow.
- Verified: tests (status decoding, stats, timeline), webview in a browser (limit, noise, tree reveal, focus fit, LR, playback, run bar). Not yet in a real VS Code window.

## Post-MVP 7 — Request DX (token, response)

- No popups during a run: the toolbar's endpoint search box (Ctrl+K; filters by words, recently run first, list rebuilt after a save) or Send Test Request only picks the endpoint and opens its diagram with the Run bar; inline minimal-API lambdas get a placeholder box so they can be run too.
- Token lives in the Run bar (`token:set` / `token:reveal` / `token:state`): preview + JWT expiry, Save token / Show / Copy / Clear. 401/403 → `needsToken` opens the field. Login responses with a JWT are saved automatically.
- `RunResult` (summary incl. with/without token, pretty body ≤20 kB, headers, what was sent with the token shortened, recorded) → Response box off the root + side panel; saved per endpoint in `workspaceState` and restored with the Run bar.
- No recording → still shows the response, plus a "Copy setup" hint instead of a warning popup.
- `test/request.test.ts`: fake app (login + protected endpoint + self-recording) drives `run()`: 401 → needsToken; login → token saved; next call sends it; results saved per endpoint; token never shown whole.

## Post-MVP 8 — Zero-config recording (.NET first)

Goal: install the update, restart the app in a new terminal, ▶ Run → timings. No packages, no `Program.cs` edits.

How: .NET loads any DLL named in `DOTNET_STARTUP_HOOKS` before the app's `Main`. FlowLens ships that DLL and puts the variable into the editor's terminals and debug sessions. The app never knows.

1. **Hook DLL** — `agents/dotnet/StartupHook.cs` (class `StartupHook`, `static void Initialize()`), framework-only, no NuGet packages, target `net8.0`. Built by `npm run build:agent` → `dist/agent` (part of `vscode:prepublish`; CI installs .NET 8), shipped inside the `.vsix` (~18 kB).
   - `ActivityListener` on `Microsoft.AspNetCore`, `System.Net.Http`, `Npgsql` (+ any source named in `FLOWLENS_SOURCES`).
   - `DiagnosticListener` for what has no `ActivitySource` on older runtimes: ASP.NET Core request/route/MVC action, `HttpHandlerDiagnosticListener`, EF Core `CommandExecuted` (covers SQL Server, SQLite, MySQL).
   - On each SQL/HTTP span: `new StackTrace(true)` → first frames in app code → `code.filepath` / `code.lineno` / `code.function` + the frame chain. That fills the controller → handler → repository boxes without MediatR spans (closes the open ticket "fill handler/service boxes from code").
   - Batch every 500 ms → OTLP **JSON** `POST` to `FLOWLENS_ENDPOINT` (receiver already decodes JSON). Fails silently; never throws into the app.
   - Only active when the process is an ASP.NET Core app (skip `dotnet` CLI, MSBuild, language server — they inherit the variable too).
2. **Terminals** — `ctx.environmentVariableCollection` sets `DOTNET_STARTUP_HOOKS` + `FLOWLENS_ENDPOINT` when the workspace has a `.csproj` targeting `net8.0`+ (older runtime → no hook, keep Copy Setup). Description: "FlowLens recording". Old terminals get the editor's "relaunch" marker.
3. **Debugging** — `registerDebugConfigurationProvider('*')` → `resolveDebugConfiguration` adds the same `env` for `coreclr` / `dotnet` sessions.
4. **Receiver** — start it automatically on activation when step 2 applies (not only on ▶ Run). Drop spans whose `traceId + spanId` was already stored (app that also has its own OTel setup sends each span twice).
5. **Run bar** — "No recording arrived" becomes "Restart your app in a new terminal so FlowLens can watch it" + `Open terminal` button. `Copy setup` moves to a small "Docker / other machine" link.
6. **Setting** — `flowlens.recording.autoAttach` (default `true`) removes the variable from terminals and debug sessions.
7. **Tests** — sample `samples/dotnet-bank` with no OTel code: `dotnet run` in an injected terminal → `POST /api/Transfers` → spans with `code.*` arrive; MSBuild/`dotnet build` unaffected; hook missing / wrong runtime → app still starts.

Safety: the variable only exists in the editor's terminals and debug sessions, never in Docker images, CI or servers. Data goes to `127.0.0.1` only; redaction stays in the receiver.

Not covered: per-method own time for methods that do no SQL/HTTP (shown as "time in code" on the closest box). Apps in Docker or on another machine keep the Copy Setup path.

Status: implemented as planned, with these differences:
- The hook listens to **every** `ActivitySource` except `Experimental.*` (so the app's own sources show up too; `FLOWLENS_SOURCES` dropped). Spans go out over a raw socket, so sending never records itself.
- SQL boxes are named from the SQL (`SELECT Accounts`), not the driver's span name (`UNKNOWN`, `main`).
- Boxes from the call stack show `X ms in SQL/HTTP`; boxes with calls below them add `· X ms in code`.
- Duplicate spans are merged by `traceId + spanId` (attributes of both kept).
- Verified (macOS, outside VS Code): .NET 8 app via `dotnet run` with the hook — request route/status/errors, Npgsql (Postgres 16), EF Core SQLite, outgoing HttpClient, stacks, the app's `traceparent`; `dotnet-bank` (.NET 10) with all OTel packages removed; FlowLens's `decodeJson`/`redact`/`isRequest` on the real payload; `dotnet build`/`run` unaffected. `npm test`: stack → method chain, SQL names, "in code", .NET version guard, duplicate merge.
- Not verified yet: inside a real VS Code/Cursor window (terminal variable, debug provider, Run bar hint), Windows, .NET 9 HttpClient tags.

Later, same pattern per language: Java `JAVA_TOOL_OPTIONS=-javaagent:` (OTel agent jar, downloaded once), Node `NODE_OPTIONS=--require` (bundled register script), Python `opentelemetry-instrument` in the venv, Go `GOFLAGS=-overlay` injecting a setup file at build time.

## Post-MVP 9 — Safe saved requests + agent access

### A. Security — what is done

Before: `workspaceState` (`state.vscdb`, an SQLite file in the editor's workspace storage, e.g. `~/Library/Application Support/Cursor/User/workspaceStorage/<id>/`) held each endpoint's last request body and response **in plain text** (login password, `accessToken`/`refreshToken`).

- **Everything is still kept** (bodies with passwords, responses with tokens, URLs) — re-running never asks again.
- **Encrypted on disk** — AES-256-GCM (Node `crypto`, `src/request.ts`). A random 256-bit key is created once and kept in the OS keychain (secret storage, `flowlens.key`), never in a file. Saved data = one base64 blob (iv 12 B + auth tag 16 B + ciphertext), new iv on every save. Plain text exists only in memory while the editor runs.
- **Tamper / lost key** → the blob fails to decrypt, saved requests are dropped and logged, never a crash or trusted.
- **Old plain-text data** (≤ 0.3.3) is encrypted on first load; the plain copy is overwritten.
- **Auto-delete after 24 h** — each saved request has `savedAt`; older than `flowlens.keepRequestsHours` (default 24) is deleted on start and every hour. The 🔑 token (keychain, `{ token, savedAt }`) follows the same rule.
- **`FlowLens: Forget All Saved Data`** — deletes saved requests, answers, base URL and token now.
- **Checked** — saved flows (`.flowlens.json`), Mermaid and AI prompts contain only boxes and arrows: no response body, no token (the Response box is not part of a flow).
- **Tests** (`test/request.test.ts`) — stored value holds no readable body/token/endpoint; decrypt round trip; one changed byte → dropped; 25 h later → request and token gone; plain-text migration.

Protects copies of the editor's files (backups, stolen disk, synced folders). Not malware running as the user — it can ask the keychain the same way FlowLens does.

### B. Agents read recordings (MCP) — what is done

1. **New findings** (`traceFlow`, shown as ⚠ in the diagram too):
   - **Different SQL queries one after another** (same for outgoing HTTP) → ⚠ on the deepest method that makes all of them, e.g. "2 SQL queries ran one after another (SELECT promoters, SELECT teams) — could they be one query, or run at the same time? (EF Core: one DbContext runs one query at a time — combine them, or use IDbContextFactory…)". The same query repeated stays the N+1 warning.
   - **Far-away database** — when even the fastest query takes 30+ ms → ⚠ on the request: "the database looks far away (VPN / SSH tunnel)… times are mostly network".
2. **MCP server inside the extension** (`src/mcp.ts`, no extra packages): Streamable HTTP, JSON answers, `http://127.0.0.1:4319/mcp/<secret>` (`flowlens.mcp.port`; secret = random 32 bytes in `~/.flowlens/secret`, see Post-MVP 10). Listens on 127.0.0.1 only; any other path gets **404, never 401** — on a 401 Cursor starts an OAuth login FlowLens doesn't have ("Waiting for callback…", seen in 0.3.4). The secret is in the path, not a header, because clients always send the URL. Starts with the editor, reads recordings from memory.
   - Cursor: registered automatically (`vscode.cursor.mcp.registerServer`). VS Code: `mcpServerDefinitionProviders` + `vscode.lm.registerMcpServerDefinitionProvider`.
   - Claude Code: `FlowLens: Set Up Claude Code` runs `claude mcp add --transport http --scope local flowlens <url with secret>` in the workspace folder (stored in `~/.claude.json`, nothing written into the repo; re-run replaces the old entry). No `claude` command → error message pointing to Copy MCP Config.
   - Other agents: `FlowLens: Copy MCP Config` → `.mcp.json` entry with the secret (don't commit it).
   - Off when `flowlens.ai.enabled` is false (server stopped, unregistered).
3. **Tools (read-only)**
   - `flowlens_list_runs` — recorded endpoints: runs, avg and slowest ms, failures.
   - `flowlens_get_findings(endpoint)` — slowest boxes (own time) with file:line and SQL, warnings, errors, call tree.
   - `flowlens_get_box(endpoint, box)` — one box: time per call (avg/min/max), warnings, error, file:line, code.
4. **Tests** (`test/mcp.test.ts`) — wrong path / no secret / `/.well-known/oauth-*` → 404; initialize / notification / tools list; findings and box text; SQL value and `authorization` attribute absent even with `hideSecrets` off; AI off → no server. Checked with the official MCP Inspector client (`tools/list`, `tools/call`).

**What agents CAN see**

- Recorded endpoints (`POST /api/auth/login`), number of runs, times (avg/min/max, "in SQL/HTTP", "in code").
- Warnings (N+1, one after another, far-away DB) and error messages from failed spans (as the app wrote them).
- Method names, file:line and method source code (the agent can read the repo anyway).
- SQL text with values replaced by `?`; outgoing URLs with query values hidden.

**What agents CANNOT see**

- The 🔑 token, passwords, request bodies, response bodies, response headers — they live only in the Run bar's encrypted store, which the MCP server never reads.
- Span attributes named like password, token, authorization, cookie, secret — always `[redacted]` in MCP answers, even when `flowlens.recording.hideSecrets` is off.
- SQL parameter values, emails/long numbers in URLs.
- Anything when `flowlens.ai.enabled` is false; anything without the secret URL.
- File changes, or requests the user didn't allow: GET runs freely, POST/PUT/PATCH/DELETE need "Send" in an editor dialog every time (Post-MVP 11).

The only body agents get: the error text of a 4xx answer to a request they sent themselves (so they can fix their body). Never successful answers.

Verified in Cursor (0.3.5): `extension-flowlens` connects (no OAuth prompt).

## Post-MVP 10 — Many editor windows

Problem (seen on Twists): one fixed port (4318) for all windows. The first window to open got it, so Twists' recordings landed in the FlowLens window and the Twists window said "No recording arrived". A failed `listen` also left FlowLens thinking it was recording.

1. **Own port per window** — each window records on its own port (any free one, the same as last time when possible: `workspaceState` `flowlens.ownPort`). `FLOWLENS_ENDPOINT` in that window's terminals/debugger points there (`environmentVariableCollection` is per workspace). Rule: *recordings go to the window the app was started from.* Fixed: a port that fails to open is never counted as recording (`servers` list in `otlp.ts`).
2. **Port 4318 for outside apps** (Docker, other machines, Copy Recording Setup, `flowlens.recording.port`) — the first window gets it; status bar tooltip says which ports this window has. Another window has it → log + (on Start Recording) "go to the X window · Receive them here". `FlowLens: Receive Outside Apps Here` asks the holder to let go (`release`), then takes it.
3. **Windows share pieces of a request** — windows list themselves in `~/.flowlens/windows/<pid>.json` (name, port, has 4318; closed windows removed when seen) and talk over 127.0.0.1 at `/flowlens/<secret>/…` on their own port. After ▶ Run, FlowLens asks the other windows for spans of its request ids: the app may run from another window, and a called service (e.g. middleware in its own window) adds its part → one diagram across services. Boxes of another service only map to code through their own files (never a same-named route/method of this project).
4. **One MCP address for all windows** — the window with port 4319 answers; tool calls go to every window (each maps its own recordings to its own code). `flowlens_list_runs` lists per project (`## TwistsBackend`), findings/box come from the window that has the endpoint (`project` narrows it). Others retry the port every 30 s, so agents keep working when that window closes. Every window registers the same address; closing a window doesn't unregister.
5. **Shared secret** — `~/.flowlens/secret` (mode 600), created once: written to a temp file, then hard-linked into place, which fails if another window was first. No more each-window-its-own-secret race.
6. **Tests** — `test/windows.test.ts`: shared secret, peers list (not itself, closed windows removed), spans pulled and merged without duplicates; busy port → not recording; free port picked; peer paths. `test/mcp.test.ts`: two windows behind one address, per-project list, findings routed to the right window, errors from all windows.

Not verified yet: several real Cursor windows (Twists + a middleware) end to end.

## Post-MVP 11 — Agents test endpoints; history and before/after

Goal: an agent writes test bodies, runs every endpoint, finds the slow parts, fixes them and proves it with a before/after.

1. **History** (`src/history.ts`) — every recorded ▶ Run (Run bar or agent) is saved to the editor's hidden per-workspace `storageUri` (`runs/<ms>-<endpoint>.enc`, AES-256-GCM encrypted with the OS keychain key, outside the repo so `docker build` / git never copy it). Each file: endpoint, time, ok, runs, ms per request, SQL per request, git commit (+ "changed" when uncommitted changes), and the flow — boxes with **their code at that moment**, timings, playback timeline, SQL with values hidden. No tokens, headers or bodies. Deleted after `flowlens.keepRunsDays` (30), checked hourly.
2. **History in the diagram** — `History` button: newest first; click = replay that run (its saved code, its timeline); tick two → `Compare before → after`: the newer flow with `(+/−ms)` on each box, `· new` on boxes that weren't there, and a line on top: "before … 412 ms, 23 SQL → after … 96 ms, 2 SQL · 4.3× faster · gone: SELECT Items".
3. **Endpoint search** — toolbar `▶ Run an endpoint…` (Ctrl+K): every HTTP endpoint, recently run first; picking opens its flow with the Run bar (last body or an example; token kept).
4. **MCP tools for testing**
   - `flowlens_list_endpoints` — verb, route, file:line (the agent reads the request type there to write a body).
   - `flowlens_run(endpoint, body?, path?, times?)` — same as ▶ Run: the user watches it in the editor, it is saved to history, FlowLens adds the token (login first: its token is kept). Not GET → modal "Send" every time. Returns status summary, recorded or not, and only the error text of 4xx answers.
   - `flowlens_history(endpoint?)`, `flowlens_compare(endpoint, before?, after?)` — default: the endpoint's last two runs; total time, SQL count, boxes that changed most.
5. **Playback speed** 0.1× / 0.25× / 0.5× / 1× / 2×.
6. **Tests** — history saved without token/bodies, `.gitignore`, compare line (`test/request.test.ts`); tool list (`test/mcp.test.ts`).

Later: a "Run all" button (the agent can already do it); keep runs from requests made in the app itself, not only ▶ Run.

## Post-MVP 12 — Security Hardening

Full threat list and fixes in [`SECURITY.md`](SECURITY.md):
- **Workspace Trust** (`package.json`, `extension.ts`, `mcp.ts`, `request.ts`, `history.ts`): recording, `.NET` auto-attach, test requests, history and MCP stay off in untrusted folders; sensitive settings in `restrictedConfigurations`.
- **Startup hook & debug config** (`extension.ts`, `StartupHook.cs`): `hookEnv` wins over `launch.json` `c.env`; hook refuses non-loopback hosts and posts to `/<secret>/v1/traces`.
- **Agent SSRF & token scope** (`mcp.ts`, `request.ts`): `flowlens_run` locks `args.path` to the same origin and route pattern; `fetch` uses `redirect: 'manual'`; saved tokens bind to their issuing origin and only auto-capture from auth routes.
- **Local servers & peers** (`otlp.ts`, `mcp.ts`, `windows.ts`): `Origin` / `Sec-Fetch-Site` rejected (`403`); 10 MB / 1 MB body caps + gzip `maxOutputLength`; signed `<pid>.json` (`0o600`), HMAC peer proofs (raw secret never sent to peer ports), 24 h secret rotation, `timingSafeEqual`.
- **History, regex, shared flows & updater** (`history.ts`, `otlp.ts`, `recording.ts`, `share.ts`, `main.tsx`, `host.html`): git hooks disabled (`fsmonitor=false`, `hooksPath=/dev/null`); stronger `redact()` + always-redacted `0o600` history files; ReDoS guards; workspace-only paths; SHA-256 digest check on GitHub `.vsix` updates.

## Known MVP Limits

- Debug-stack highlights of a moved box return on the next pause.

**Total: ~2 weeks.**
