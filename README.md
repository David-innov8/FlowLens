# FlowLens

See your app as a clickable diagram of methods (boxes) and calls (arrows), with the code inside each box.

- **Open** — `FlowLens: Open` opens the diagram empty. Pick an endpoint in `▶ Run an endpoint…` when you are ready.
- **Browser** — `FlowLens: Open in Browser` or the **Browser** button shows the same diagram in your web browser. FlowLens then shows the live link so you can copy it. The page is only on this computer (`127.0.0.1`) and works only while this Cursor window is open. Opening a file, breakpoints, and showing the full token still happen in the editor.
- **▶ Flow** — click it above a controller action, handler or hub method (or right-click any method → Show Flow From Here). Click `+` on a box to see what it calls. This is the **full code map**: methods as boxes, arrows for who calls whom.
- **Breakpoints** — click a line number in a box; it stays in sync with the editor.
- **Debugging** — the paused call path lights up, one colour per thread/goroutine.
- **Entry Points** — `FlowLens: Show Entry Points` lists HTTP endpoints (ASP.NET, Go, Express, Flask/FastAPI, Spring), gRPC services and SignalR hub methods.
- **Recording** — draws what a real request did, with timings. .NET 8+ apps started from the editor are recorded with no setup; others send OpenTelemetry traces to `http://localhost:4318` (`FlowLens: Start Recording Requests`).
- **Find slow spots** — `FlowLens: Send Test Request` calls an endpoint of your locally running app (1, 10 or 50×) and opens the **request map**: the path that ran, including database queries, red boxes = where the time goes, ⚠ = repeated SQL/HTTP (N+1), different queries or HTTP calls that ran one after another, or a far-away database. Change code, then `Replay Last Test Request` shows `(+/− ms)` per box. Recorded traffic with several runs of one endpoint can be opened as an average too. Before ▶ Run, if the language tools for the full code map are missing, FlowLens asks whether to install them. You can install, or run anyway and only see the request map.
- **Code map or request map** — the diagram toolbar has **Code map** and **Request map**. After a run, Code map puts that request on your code: method boxes in code order, with timings, heat and SQL on the methods that ran. Request map is only the path that ran, slowest calls first. ▶ Run keeps the map you picked. Switch any time after a run.
- **Share** — save as `.flowlens.json`, copy as Mermaid, or export PNG.
- **AI** — Explain / Ask about the flow on screen (uses the editor's language model, or copies the prompt). Turn off with `"flowlens.ai.enabled": false`.
- **History and before/after** — every recorded ▶ Run is kept 30 days in hidden editor storage (AES-256-GCM encrypted via OS keychain, outside your repo so `docker build` and git never touch it; timings, the code of each box at that moment, git commit — no tokens or bodies). `History` replays any of them; tick two to compare: `+/−ms` on every box and "412 ms → 96 ms · 23 → 2 SQL · 4.3× faster". Playback goes down to 0.1× speed.
- **Agents (MCP)** — Cursor and VS Code agents can read recordings through FlowLens's built-in MCP server (registered automatically; Claude Code: `FlowLens: Set Up Claude Code`, once per project; other agents: `FlowLens: Copy MCP Config`). Tools: `flowlens_list_runs`, `flowlens_get_findings` (slowest boxes, ⚠ warnings, errors, call tree with file:line), `flowlens_get_box`, and for testing `flowlens_list_endpoints`, `flowlens_run` (the agent writes the body; FlowLens adds your token; anything but GET asks you first), `flowlens_history`, `flowlens_compare`. Ask your agent "why is POST /api/login slow?" or "test every endpoint, speed up the slowest and show me before/after". Agents see timings, warnings, code and SQL with values hidden — never tokens, passwords, headers or successful answers (only the error text of a 4xx answer to their own request). `127.0.0.1` only (your computer), secret address, no login, off with `"flowlens.ai.enabled": false`.
- **Happy paths** — **Scan** lists endpoints (login first, then create, then read) and asks the agent to scan the code. If the project has a Graphify map (`graphify-out/`), the agent uses that map, then reads request types and validators and writes most bodies. It saves the list with `flowlens_set_happy_paths`. Click a step to run it (FlowLens keeps the token). The agent asks you only for a real password, a file upload, a special role, or a one-time code. After a run, the step shows the time or the blocker.
- **Recording check** — the toolbar shows **Recording on**, **Recording off** or **App not running**; click it to check again. Before an agent starts testing, FlowLens sends one harmless request (`GET /flowlens-check`) and waits for its recording. If none arrives, you can fix it or continue without recording. The .NET recorder keeps working after a window reload.
- **Rerun test plan** — the agent's Happy paths list and the requests it sent are saved encrypted. **Rerun** in Happy paths or History sends them again without the agent. Passwords and other secrets are removed after 24 h (`"flowlens.keepRequestsHours"`); the rest is kept 30 days.
- **Run it from the diagram** — the `▶ Run an endpoint…` search box (Ctrl+K) lists every HTTP endpoint, recently run ones first; pick one and its flow opens with a Run bar (your token stays): verb, URL, body, 1/10/50×, ▶ Run. The answer appears as a **Response** box at the end of the flow (click it: formatted body, headers, what was sent, Copy). URL, body and last answer are remembered per endpoint. Works without the recording setup too (you get the response and the code diagram; recording adds timings and the animation).
- **Tokens** — `🔑` in the Run bar shows the saved token (`eyJhb…x9c · 23 min left` / `expired` / `No token`); paste, show, copy or clear it there, any time. Or ▶ Run your login endpoint once: a JWT in its response (`token`, `accessToken`, `access_token`, `idToken`, `jwt`) is saved automatically. Every result says `with token` or `without token`; a 401/403 opens the token field instead of a popup. Kept in the editor's secret storage, sent to localhost only. Saved requests and answers are encrypted on disk (AES-256-GCM, key in the OS keychain); they and the token are deleted after 24 h (`"flowlens.keepRequestsHours"`) or now with `FlowLens: Forget All Saved Data`. After a run, the player (⏮ ▶ ⏭, 0.5–2×, slider) replays the typical run: boxes light up in the real order, parallel calls together, failed ones in red (✖ + error message). A dot travels down each arrow when a call starts and back when it returns (green = OK, red = failed).
- **Moving around** — two-finger scroll (or the mouse wheel) moves the chart up, down, left and right. Pinch on the trackpad, or hold Cmd/Ctrl while scrolling, to zoom around the pointer. The + / − buttons and double-click zoom too, and dragging an empty spot moves the chart.
- **Big diagrams** — boxes show just their name; `{}` (or Enter) shows the code. **Open** on a method box jumps to that method in the editor. A box shows at most 8 calls (slowest first when recorded) plus “+N more”. `Hide noise` hides logging, mapping, guards and `Ok()`-style helpers (add your own with `"flowlens.hideCalls"`). `Focus` shows only the path to the selected box, with breadcrumbs. `Tree` lists every call; click one to jump there. `↓ Down` / `→ Right` flips the layout. Click a box for its details: calls per request, avg/min/max ms, error, file:line. `Find…` dims everything that doesn't match. Keyboard: arrows follow the arrows, `+` / `-` expand / collapse, Esc deselects.
- **Stays fresh** — saving a file updates its boxes; opening a saved flow finds moved methods by name.

## Install (prebuilt)

Download `flowlens-vX.Y.Z.vsix` from [GitHub Releases](https://github.com/David-innov8/FlowLens/releases) (built and attested by CI), then:

```sh
code --install-extension flowlens-vX.Y.Z.vsix    # or: cursor --install-extension ...
```

Or in the editor: Extensions view → `…` menu → **Install from VSIX…**. Then reload the window. FlowLens offers new releases itself (`"flowlens.checkForUpdates"`).

## Developing

`npm run typecheck`, `npm test`, `npm run build`. CI runs all three on every push and PR. To ship a version: bump `"version"` in `package.json`, push a tag `vX.Y.Z` — CI attaches the `.vsix` to a GitHub Release. Problems? `FlowLens: Show Log`.

## Requirements

A language extension with call hierarchy for your language, e.g. C# (`ms-dotnettools.csharp` 2.140+), Go (`golang.go`), TypeScript (built in), Python, Java. Those tools draw the **full code map**. On startup, and again before ▶ Run, FlowLens looks at the project and, if the tools are missing, asks to download them and shows a progress notice. You can skip and still record a request: you then see the path that ran and the times, without the full method tree. TypeScript and JavaScript already ship with the editor.

The full code map needs Microsoft C# (`ms-dotnettools.csharp`). FlowLens asks to download that package. Cursor's store does not list it, so FlowLens downloads the Microsoft package file and installs it.

## Recording setup

Without recording, ▶ Run still shows the response and the code diagram, but no per-box times, red boxes, ⚠ warnings or player: FlowLens can only time the whole request from outside. The Run bar then says *No recording arrived*.

**.NET 8+ — nothing to set up.** If C# tools are missing, accept FlowLens's download prompt. Then open a **new** terminal, start the API (`dotnet run`, `dotnet watch`, or F5). FlowLens puts `DOTNET_STARTUP_HOOKS` in the editor's terminals and .NET debug sessions (and keeps any hook you already use). .NET then loads FlowLens's small recorder (`dist/agent`, no NuGet packages) before your app starts. It records requests (route, status, errors), SQL (Npgsql, EF Core, and SQL Server / Dapper), outgoing HTTP and your own `ActivitySource`s, plus which of your methods led to each SQL/HTTP call. Terminals opened before FlowLens started need a restart. Class libraries on older TFMs do not turn auto-record off. Turn off with `"flowlens.recording.autoAttach": false`. A runnable app on .NET 7 or older still needs Copy Recording Setup.

Apps in Docker, on another machine or in other languages send OTLP over HTTP to `http://localhost:4318`. Run `FlowLens: Copy Recording Setup` and pick your language:

- **.NET** — paste into `Program.cs` (adds one span per MediatR handler and SQL spans). Postgres: `Npgsql.OpenTelemetry` + `.AddNpgsql()` instead of the EF Core line.
- **.NET in Docker** — Copy Setup → .NET in Docker: bind the receiver to `0.0.0.0` with a token, then point the container at `host.docker.internal:4318`.
- **Go** — `setupFlowLens` + `otelhttp` wrappers; `flowSpan(ctx)` gives a box per function.
- **Node.js** — no code changes: start the app with `--require @opentelemetry/auto-instrumentations-node/register`.

- **.NET in-memory test** — runs the whole API inside a test (no server, no real login: every request is an Admin "test-user"). For endpoints behind login without a dev token.

Test requests and login: requests go to localhost only. On 401/403 FlowLens asks once for a dev token, sends it as `Authorization: Bearer …` and keeps it in the editor's secret storage (`FlowLens: Forget Saved Token`). FlowLens never switches off login in your app.

**Several editor windows:** each window records the apps started from it (its own port), so windows never take each other's recordings. Port 4318 (outside apps) belongs to the first window; `FlowLens: Receive Outside Apps Here` moves it. When one service calls another that runs from a different window, ▶ Run shows both parts in one diagram, and agents see the recordings of all windows, labeled by project.

Others (Python, Java…): set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` and `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`. Spans with `code.filepath` + `code.lineno` map exactly to methods.

Privacy: recordings stay in memory and are wiped on `Stop Recording`. SQL values, query-string values, emails and long numbers in URLs, and attributes like `password`, `token`, `authorization`, `cookie` are hidden before storing (`"flowlens.recording.hideSecrets"`). Health checks and background jobs are kept separately (up to 50) so they never push out your last 100 real requests.

New here? Open the walkthrough: Command Palette → `Welcome: Open Walkthrough` → *Get started with FlowLens*.
