# FlowLens

See your app as a clickable diagram of methods (boxes) and calls (arrows), with the code inside each box.

- **▶ Flow** — click it above a controller action, handler or hub method (or right-click any method → Show Flow From Here). Click `+` on a box to see what it calls.
- **Breakpoints** — click a line number in a box; it stays in sync with the editor.
- **Debugging** — the paused call path lights up, one colour per thread/goroutine.
- **Entry Points** — `FlowLens: Show Entry Points` lists HTTP endpoints (ASP.NET, Go, Express, Flask/FastAPI, Spring), gRPC services and SignalR hub methods.
- **Recording** — `FlowLens: Start Recording Requests` receives OpenTelemetry traces on `http://localhost:4318` and draws what a real request did, with timings.
- **Share** — save as `.flowlens.json`, copy as Mermaid, or export PNG.
- **AI** — Explain / Ask about the flow on screen (uses the editor's language model, or copies the prompt).

## Install (prebuilt)

```sh
git clone https://github.com/David-innov8/FlowLens.git
code --install-extension FlowLens/releases/flowlens.vsix    # or: cursor --install-extension ...
```

Or in the editor: Extensions view → `…` menu → **Install from VSIX…** → pick `releases/flowlens.vsix`. Then reload the window.

After changing the code, refresh the prebuilt file with `npm run build && npm run release`.

## Requirements

A language extension with call hierarchy for your language, e.g. C# (`ms-dotnettools.csharp` 2.140+), Go (`golang.go`), TypeScript (built in), Python, Java.

Debugging in Cursor: Microsoft's C# debugger is licensed for VS Code only; use Cursor's own C# extension/debugger there.

## Recording setup

Send OTLP over HTTP to `http://localhost:4318`. For ASP.NET Core run `FlowLens: Copy .NET Recording Setup` and paste it into `Program.cs` (adds one span per MediatR handler and SQL spans). For other .NET/Python apps set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` and `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`. Spans with `code.filepath` + `code.lineno` map exactly to methods. Health checks and background jobs are recorded but not listed.

New here? Open the walkthrough: Command Palette → `Welcome: Open Walkthrough` → *Get started with FlowLens*.
