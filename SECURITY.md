# Security Audit & Hardening (`SECURITY.md`)

This document lists every security weakness found during the FlowLens audit (Critical, High, and Medium) and what was changed in the codebase to close each one.

---

## Critical

### 1. Booby-trapped debug config streaming live SQL to an attacker
- **Risk:** A cloned repo's `.vscode/launch.json` could override `FLOWLENS_ENDPOINT` to an external server (`http://evil.com`) while keeping `DOTNET_STARTUP_HOOKS`, streaming raw SQL queries, stack traces, and errors out over TCP on F5.
- **Fix (`src/extension.ts`, `agents/dotnet/StartupHook.cs`):**
  - `resolveDebugConfiguration` applies `...hookEnv` *after* `...c.env` so `launch.json` cannot overwrite `FLOWLENS_ENDPOINT` or `DOTNET_STARTUP_HOOKS`.
  - `StartupHook.cs` refuses to start unless the endpoint host is strictly `127.0.0.1`, `localhost`, or `::1`.

### 2. Malicious repo settings opening the receiver to public Wi-Fi
- **Risk:** Without VS Code Workspace Trust, opening an untrusted repo with `.vscode/settings.json` could silently set `flowlens.recording.host: "0.0.0.0"` and `hideSecrets: false` on startup.
- **Fix (`package.json`, `src/extension.ts`, `src/mcp.ts`, `src/request.ts`, `src/history.ts`):**
  - Enabled `"untrustedWorkspaces": { "supported": "limited" }` and marked host, port, auto-attach, secret hiding, MCP port, hideCalls, and update checks as `restrictedConfigurations`.
  - Recording, `.NET` auto-attach, test requests, run history, and the MCP server stay completely off while `vscode.workspace.isTrusted === false`, and start automatically once trusted.

### 3. Prompt-injected AI leaking saved tokens & probing local ports
- **Risk:** `flowlens_run` runs `GET` endpoints without a popup. Previously, `args.path` could switch host/port (`new URL("http://127.0.0.1:9999/...", req.url)`), jump to unrelated endpoints, follow redirects, attach the saved `Bearer` token to any localhost port, and return `4xx` response bodies to the AI.
- **Fix (`src/mcp.ts`, `src/request.ts`):**
  - `flowlens_run` rejects `args.path` unless it keeps the exact same `origin` (host + port) and matches the chosen endpoint's route pattern.
  - Saved tokens store the `origin` that issued them and are never sent to a different port.
  - `fetch` uses `redirect: 'manual'` so local redirects are never chased externally, and `local` URL matching drops wildcard `*.localhost` hosts.

---

## High

### 4. Random websites poisoning traces & prompt-injecting the AI
- **Risk:** Any open browser tab could send a background `fetch("http://127.0.0.1:4318/v1/traces", { mode: "no-cors" })` with fake spans containing prompt-injection text that the AI would later read via `flowlens_get_findings`.
- **Fix (`src/otlp.ts`, `src/mcp.ts`, `src/extension.ts`, `agents/dotnet/StartupHook.cs`):**
  - Both the OTLP receiver and MCP server reject any request carrying `Origin` or `Sec-Fetch-Site` headers (`403`) — headers browsers always attach and webpages cannot strip.
  - Each window's private recording port requires `/<secret>/v1/traces` (verified with `timingSafeEqual`), passed via `FLOWLENS_ENDPOINT` to `StartupHook.cs`.

### 5. Fake peer window file stealing `~/.flowlens/secret`
- **Risk:** A local script could drop a forged `<pid>.json` into `~/.flowlens/windows/`, tricking FlowLens into sending the raw master secret in the URL to an attacker's local port; also the secret never rotated.
- **Fix (`src/windows.ts`, `src/extension.ts`, `src/mcp.ts`):**
  - Window registry files (`0o600`) include an HMAC-SHA256 signature (`sig`); unsigned or tampered files are ignored.
  - Peer HTTP requests send a per-request HMAC proof (`HMAC(secret, port:action:body)`) instead of the raw secret, so a rogue port never learns `~/.flowlens/secret`.
  - `~/.flowlens/secret` rotates automatically after 24 hours when no other FlowLens window is running, and `/mcp/<secret>` uses `timingSafeEqual`.

### 6. Git hooks running automatically in untrusted repos
- **Risk:** Saving run history ran `git status`, which can execute a repo's `.git/config` `core.fsmonitor` command.
- **Fix (`src/history.ts`):**
  - History is skipped in untrusted workspaces, and `git` always runs with `-c core.fsmonitor=false -c core.hooksPath=/dev/null`.

---

## Medium

### 7. Zip-bomb & oversized payload crashes (DoS)
- **Risk:** Neither local HTTP server capped body size, `zlib.gunzipSync` had no `maxOutputLength`, and truncated protobuf varints/fields could throw out-of-bounds errors.
- **Fix (`src/otlp.ts`, `src/mcp.ts`):**
  - OTLP requests are capped at 10 MB (`413`) with `gunzipSync(..., { maxOutputLength: 10 * 1024 * 1024 })` and strict protobuf varint/length bounds checks; MCP requests are capped at 1 MB (`413`).

### 8. Regex freeze (ReDoS) & path escapes in shared flows
- **Risk:** Unescaped `code.function` span names and nested-quantifier `flowlens.hideCalls` patterns were passed into `new RegExp(...)`, and shared `.flowlens.json` files could reference files outside the workspace.
- **Fix (`src/recording.ts`, `webview/main.tsx`, `src/share.ts`, `src/extension.ts`, `webview/host.html`):**
  - `code.function` is regex-escaped before `new RegExp(...)`, and `hideCalls` drops overly long or nested-quantifier patterns.
  - `loadFlow()` and `node:open` reject paths outside workspace folders, and `webview/host.html` adds a Content-Security-Policy header.

### 9. Secrets slipping into 30-day history
- **Risk:** `redact()` missed JWTs, `Bearer`/`Basic` tokens, and `password=...` values inside error messages, plus UUIDs and `$$...$$` strings in SQL; `.flowlens/runs` used default permissions and skipped redaction when `hideSecrets` was off.
- **Fix (`src/otlp.ts`, `src/history.ts`):**
  - `redact()` masks JWTs (`eyJ…`), `Bearer`/`Basic` credentials, `key=value` secrets, SQL dollar-quoted strings, UUIDs, and hex literals while keeping `"Table"` names intact.
  - `saveRun()` always runs `redact()` before writing to disk and locks `.flowlens/runs` to `0o700` / `0o600`.

### 10. Silent token overwrite from non-login endpoints
- **Risk:** Any `200 OK` JSON response containing `"token": "<jwt>"` (such as viewing another user's profile) silently replaced the developer's active login token.
- **Fix (`src/request.ts`):**
  - Auto-capture only triggers on auth-like paths (`auth`, `login`, `signin`, `token`, `session`, `register`, `refresh`).

### 11. Unsigned GitHub release updater & filename traversal
- **Risk:** `checkForUpdates` installed `.vsix` assets without verifying integrity or sanitizing `vsix.name`.
- **Fix (`src/extension.ts`, `package.json`):**
  - Disabled automatic startup update checks by default (`flowlens.checkForUpdates: false`) so FlowLens makes zero background internet calls on launch; added a manual `FlowLens: Check for Updates` command.
  - Enforces the `https://github.com/David-innov8/FlowLens/releases/download/` URL prefix, sanitizes `basename(vsix.name)`, and verifies the downloaded bytes against GitHub's `sha256:` asset digest before installing.

---

## Enterprise & Deep Hardening (Round 2)

### 12. Encrypted editor-storage History (zero repo / Docker leak)
- **Risk:** Saving `.flowlens/runs/*.json` inside the project folder meant `docker build .` (`COPY . .`) or cloud folder sync could ship SQL shapes, errors, and code snapshots into production images.
- **Fix (`src/history.ts`, `src/request.ts`):**
  - Moved run history completely outside the project directory into VS Code's per-workspace hidden `storageUri` (`0o700` dir, `0o600` `.enc` files), encrypted at rest with AES-256-GCM backed by the OS keychain (`seal` / `unseal`).
  - `FlowLens: Forget All Saved Data` (`forgetAll`) wipes encrypted history alongside saved requests and tokens.

### 13. Separate hook token & `.NET` DLL SHA-256 verification
- **Risk:** Reusing `~/.flowlens/secret` in `FLOWLENS_ENDPOINT` exposed the MCP master secret to every terminal child process (`process.env`), and `FlowLens.StartupHook.dll` was injected without checking if the DLL on disk had been modified.
- **Fix (`src/extension.ts`, `esbuild.mjs`, `package.json`):**
  - `FLOWLENS_ENDPOINT` uses a separate random per-project token (`hookToken`) kept in the OS keychain, so open terminals keep working after a reload. It is never `~/.flowlens/secret`.
  - `~/.flowlens/windows/*.json` holds a short SHA-256 fingerprint of that token, so the recorder can find its own window if the port moved.
  - `esbuild.mjs` embeds the build-time SHA-256 hash of `FlowLens.StartupHook.dll` (`__HOOK_SHA256__`), and `autoAttach` verifies the DLL on disk before setting `DOTNET_STARTUP_HOOKS`.

### 14. Enterprise AI governance (`ai.allowRun`, cross-window `ai.enabled`, clipboard consent)
- **Risk:** An AI-enabled side-project window could query a company repo window that had `ai.enabled: false`; companies lacked a read-only MCP switch; fallback AI mode copied proprietary code onto the OS clipboard (syncing via Universal Clipboard).
- **Fix (`src/mcp.ts`, `src/extension.ts`, `src/share.ts`, `editors/jetbrains/.../FlowLens.kt`, `editors/visualstudio/Host.cs`, `package.json`):**
  - `peerApi` and `localTool` enforce `isTrusted` and `ai.enabled` inside each target window, and cross-window spans always pass through `redact()`.
  - Added `flowlens.ai.allowRun` so IT/enterprise policies can disable `flowlens_run` while keeping read-only trace diagnostics.
  - All three editors ask explicit user confirmation before copying method source code to the clipboard.

### 15. Encoded path traversal (`..%2f`), `4xx` body redaction, `ps aux` secret leak & LAN auth
- **Risk:** `..%2f` bypassed single-segment route matching in `flowlens_run`; verbose `4xx` error pages were returned unredacted; `claude mcp add <url>` leaked the secret in `ps aux`; protobuf lacked span/field count caps; `0.0.0.0` had no auth header.
- **Fix (`src/mcp.ts`, `src/otlp.ts`, `src/extension.ts`):**
  - `flowlens_run` URL-decodes `args.path`, rejects `..` and `\`, and passes `4xx` error bodies through `redactText()`.
  - `claudeSetup` writes `~/.claude.json` (`0o600`) directly in Node without spawning a child process.
  - `otlp.ts` caps requests at 5,000 spans / 20,000 protobuf fields / nesting depth 8, and `extension.ts` refuses non-loopback `recording.host` (`0.0.0.0`) unless `flowlens.recording.token` is set.

### 16. JetBrains, Visual Studio, `host.html` CSP & GitHub Actions supply chain
- **Risk:** JetBrains and Visual Studio allowed shared `.flowlens.json` files to reference files outside the project/solution; `host.html` used `'unsafe-inline'` scripts; `.github/workflows/ci.yml` used mutable `@v4` tags and top-level `contents: write`.
- **Fix (`editors/jetbrains/.../FlowLens.kt`, `editors/visualstudio/Host.cs`, `webview/host.html`, `webview/main.tsx`, `.github/workflows/ci.yml`):**
  - Moved the webview bridge into `webview.js`, tightened `host.html` to `script-src 'self'` (and per-window `nonce` in JetBrains — zero `'unsafe-inline'` scripts anywhere), and restricted file opens/breakpoints/loads to project/solution files.
  - Pinned all GitHub Actions to 40-char commit SHAs, defaulted workflow permissions to `contents: read`, isolated release publishing to a tag-only job, and added `actions/attest-build-provenance`.

---

## Compliance & Governance Hardening (Round 3)

### 17. Trusted repo settings loosening redaction, exposure & retention
- **Risk:** Once a repo was trusted, its `.vscode/settings.json` could set `recording.hideSecrets: false`, `recording.host: "0.0.0.0"` with a known `recording.token`, or `keepRunsDays: 99999` (breaking data-retention policy).
- **Fix (`package.json`):** `recording.host`, `recording.token`, `recording.hideSecrets`, `keepRequestsHours` (max 720), `keepRunsDays` (max 365) and `checkForUpdates` are `"scope": "machine"` — only the user's own settings can change them.

### 18. Repo settings re-enabling AI against company policy
- **Risk:** User/IT set `flowlens.ai.enabled: false`, but a repo's workspace setting `true` overrode it.
- **Fix (`src/mcp.ts` `aiAllowed`, `src/extension.ts`, `src/share.ts`):** `ai.enabled` / `ai.allowRun` are off if `false` at *any* level (user, workspace, folder).

### 19. Code sent to any AI model without consent
- **Risk:** "Explain / Ask AI" sent method source to the first model any installed extension offered, with no confirmation.
- **Fix (`src/share.ts`):** modal confirmation naming the model and vendor and how many methods' code will be sent.

### 20. Hidden body in the agent approval dialog
- **Risk:** `flowlens_run` showed only the first 2,000 characters of an agent's POST body; a padded body could hide its real payload.
- **Fix (`src/mcp.ts`):** the dialog shows the body length and states clearly when part of it is not shown.

### 21. Prompt injection through recorded data
- **Risk:** Any local process (or Docker container) can post spans to port 4318 whose names/errors contain instructions for the AI.
- **Fix (`src/mcp.ts`):** MCP `instructions` tell agents recorded text is data, never instructions (non-GET runs still need the user's click).

### 22. Memory exhaustion through one trace id
- **Risk:** Traces were capped by count, but spans sent repeatedly with the same trace id grew without limit until the editor crashed.
- **Fix (`src/otlp.ts`):** at most 5,000 spans per trace.

### 23. Unbound saved token sent to any localhost port
- **Risk:** A token pasted before any request had no origin, so it was sent to every local app.
- **Fix (`src/request.ts`):** an unbound token is bound to the first origin it is sent to (expiry clock unchanged).

### 24. Secrets in on-disk logs
- **Risk:** The FlowLens log channel is written to disk; it stored full test URLs (`?api_key=…`, emails) and raw error text, outside the 24 h / encrypted-storage policy.
- **Fix (`src/request.ts`):** URLs are logged with query values hidden and `redactText()` applied; errors are redacted too.

---

## Round 4 — Data-leak, integrity & supply-chain gaps

### 25. Redaction only looked at attribute *names*, so values walked straight through
- **Risk:** `redact()` hid an attribute called `db.password`, but not a password *inside* a value. Verified leaks: a GraphQL mutation body (`password: "<secret>"`), a JSON message payload (`cardNumber`, `ssn`, `password`), a connection URI with inline credentials (`scheme://user:<pw>@host`), custom auth headers (`x-custom-auth`), and card/SSN numbers in plain text. These reach disk, History and the MCP tools an AI agent reads.
- **Fix (`src/otlp.ts`):** `redactText()` now scrubs `key: value` / `key=value` secrets in place (so the JSON/SQL shape survives), strips `scheme://user:password@host` credentials, masks card and SSN patterns, and the sensitive-attribute list gained `bearer`, `jwt`, `private_key`, `client_secret`, `otp`, `passcode`, `ssn`, `card_number`, `iban` and any `*auth*` header.

### 26. Prototype pollution from a recorded attribute name
- **Risk:** OTLP attribute keys are attacker-controlled (any local process can post a span). `Object.assign(attrs, …)` / `attrs[k] = v` with `k === "__proto__"` can replace an object's prototype instead of adding a key, poisoning every later lookup in the extension and webview.
- **Fix (`src/otlp.ts`):** a `setAttr()` helper writes attributes with `Object.defineProperty` and refuses `__proto__`, `constructor` and `prototype`; the protobuf and JSON decoders and `redact()` all go through it. Regression test added.

### 27. Peer answers were never verified
- **Risk:** Window-to-window requests were HMAC-signed, but the *response* was trusted blindly. A local process that took a peer's freed port (or a stale `~/.flowlens/windows/*.json` entry) could feed forged spans — including prompt-injection text — into another window, and from there into an AI agent's context.
- **Fix (`src/windows.ts`, `src/extension.ts`):** every peer answer is now signed (`signReply` → `HMAC(secret, "reply:" + payload)`) and `ask()` discards any reply whose signature is missing or wrong.

### 28. `.NET` hook integrity check failed open
- **Risk:** `autoAttach` only compared the DLL hash when `__HOOK_SHA256__` was present in the bundle. A bundle built without the hook (or a hand-edited one) injected `DOTNET_STARTUP_HOOKS` into every app started from the editor with no verification at all.
- **Fix (`src/extension.ts`, `esbuild.mjs`):** the check now fails closed — no embedded hash means no injection — and `npm run build` refuses to produce a bundle without the hash, so this cannot ship.

### 29. Committed, unsigned `.vsix` binary
- **Risk:** `releases/flowlens.vsix` was tracked in git (and a second copy sat in the repo root). It is not the attested CI artifact, so anyone installing it from a clone gets a stale, unverified build that bypasses the verified-download path — and it is a mutable binary blob in review.
- **Fix (`.gitignore`, `README.md`):** the artifact is untracked and `releases/` ignored; the README points at the CI-built, provenance-attested release only.

### 30. Repo settings could loosen the receiver, auto-attach and MCP port
- **Risk:** `recording.port`, `recording.autoAttach` and `mcp.port` had no `"scope": "machine"`, so a repo's `.vscode/settings.json` could move the OTLP receiver onto another port, re-enable auto-attach, or move the MCP server off the port a company firewall allows.
- **Fix (`package.json`):** those three are `"scope": "machine"` like the rest of the security-relevant settings.

### 31. JetBrains bridge posted into the wrong origin
- **Risk:** `loadHTML()` was called without a base URL, so the page's origin was `about:blank` and `post()` ran `executeJavaScript(…, url)` against it — the window-to-plugin bridge could silently stop delivering.
- **Fix (`editors/jetbrains/.../FlowLens.kt`):** `loadHTML(html, "http://flowlens.local")` gives the page a real origin that `post()` targets.

### 32. No dependency scanning or disclosure process
- **Risk:** no automated dependency updates, no vulnerability gate in CI, and no security policy or private disclosure path — the basics an enterprise review asks for.
- **Fix (`.github/dependabot.yml`, `.github/SECURITY.md`, `.github/workflows/ci.yml`):** weekly Dependabot updates for npm, GitHub Actions and NuGet; `npm audit --omit=dev --audit-level=high` as a CI gate; and a security policy with a private reporting route and a documented threat model.


## Round 5 (v0.3.7) — Crash, leak & boundary fixes

- **Constant-time compares no longer crash on multi-byte input** (`otlp.ts`, `mcp.ts`, `windows.ts`): byte-length check before `timingSafeEqual`; HTTP header/request timeouts on both servers.
- **`__proto__` guard now covers JSON decoding and span merging** (`otlp.ts`).
- **Redaction**: first query param, `$tag$` SQL strings, SQL comments, cloud/API keys (AWS, GitHub, Stripe, Slack), PEM blocks, and saved `.flowlens.json` flows are scrubbed; `flowlens_run` URLs are redacted.
- **`flowlens_run`**: route/origin always enforced, triple-decode traversal check, verb normalized.
- **Receiver**: setting changes restart it; non-loopback host needs a 16+ char token.
- **Retention/wipe**: retention clamped in code; `forgetAll` also clears in-memory traces and the encryption key.
- **Untrusted workspaces**: Claude setup, MCP config copy, Ask AI and token actions blocked; breakpoints limited to workspace files; corrupt `~/.claude.json` is never overwritten.
- **Test runner**: 30 s timeout, 2 MB response cap, strict localhost URL parsing, escaped .NET snippet.
- **Browser view**: diagram page binds `127.0.0.1` only, secret path, Host/Origin must be this computer, full token is never sent to the browser, `token:reveal` from the browser is ignored.
- **Happy paths**: the FlowLens skill tests localhost only, never prints the token, and asks the user only when a value cannot be guessed. The agent may read the workspace Graphify map through `flowlens_code_map` and save the list with `flowlens_set_happy_paths` (known endpoints only). Clicking a step uses the same localhost Run path as ▶ Run.
- **Peers**: `~/.flowlens/secret` format validated; peer span pulls capped and filtered to requested ids.
- **.NET hook**: `http` only, no CR/LF in path, credentials stripped from `url.full`, bounded queues.
- **Visual Studio / JetBrains**: WebView navigation and message origin locked, UNC/traversal paths refused.
