# FlowLens

See your app as a clickable diagram of methods (boxes) and calls (arrows), with the code inside each box.

- **Show Flow From Here** — right-click a method. Click `+` on a box to see what it calls.
- **Breakpoints** — click a line number in a box; it stays in sync with the editor.
- **Debugging** — the paused call path lights up, one colour per thread/goroutine.
- **Entry Points** — `FlowLens: Show Entry Points` lists HTTP endpoints (ASP.NET, Go, Express, Flask/FastAPI, Spring) and gRPC services.
- **Recording** — `FlowLens: Start Recording Requests` receives OpenTelemetry traces on `http://localhost:4318` and draws what a real request did, with timings.
- **Share** — save as `.flowlens.json`, copy as Mermaid, or export PNG.
- **AI** — Explain / Ask about the flow on screen (uses the editor's language model, or copies the prompt).

## Requirements

A language extension with call hierarchy for your language, e.g. C# (`ms-dotnettools.csharp` 2.140+), Go (`golang.go`), TypeScript (built in), Python, Java.

## Recording setup

Send OTLP over HTTP to `http://localhost:4318`. For .NET and Python set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` and `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`. Spans with `code.filepath` + `code.lineno` map exactly to methods.
