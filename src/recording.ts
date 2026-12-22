import * as vscode from 'vscode';
import { findEntryPoints, resolveEntry, type EntryPoint } from './entrypoints';
import { known, localFile, methodAt, methodKinds } from './graph';
import type { Span } from './otlp';
import type { CallEdge, MethodNode, SavedFlow } from './types';

const ms = (micros: number) => `${(micros / 1000).toFixed(1)} ms`;
const norm = (route: string) => route.toLowerCase().replace(/\/+/g, '/').replace(/\/$/, '');

/** Finds the method a span ran in: code.* attributes first, then function name, then HTTP route → entry point. */
async function spanMethod(s: Span, entries: () => Promise<EntryPoint[]>): Promise<MethodNode | undefined> {
  const a = s.attrs;
  const file = a['code.filepath'] ?? a['code.file.path'];
  const line = Number(a['code.lineno'] ?? a['code.line.number'] ?? 0);
  const uri = file ? await localFile(String(file)) : undefined;
  if (uri && line) return methodAt(uri, line - 1);

  const qualified = String(a['code.function'] ?? a['code.function.name'] ?? '');
  if (qualified) {
    const fn = qualified.split('.').pop()!;
    const owner = String(a['code.namespace'] ?? qualified.split('.').slice(0, -1).join('.')).split('.').pop() ?? '';
    const named = new RegExp(`(^|[.\\s)])${fn}(\\(|$)`);
    const symbols = (await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', fn)) ?? [];
    const matches = symbols.filter(
      (sym) => methodKinds.includes(sym.kind) && named.test(sym.name) && (!uri || sym.location.uri.toString() === uri.toString()),
    );
    const hit = matches.find((sym) => owner && sym.containerName.includes(owner)) ?? matches[0];
    if (hit) return methodAt(hit.location.uri, hit.location.range.start.line);
  }

  const route = a['http.route'];
  if (route && a['url.full'] === undefined) {
    const verb = String(a['http.request.method'] ?? a['http.method'] ?? '');
    const list = await entries();
    const entry =
      list.find((e) => norm(e.label) === norm(`${verb} /${route}`)) ?? list.find((e) => norm(e.label).endsWith(norm(`/${route}`)));
    if (entry) return resolveEntry(entry);
  }
}

/** Turns one recorded trace into a diagram: span → method node, parent span → child span = edge. */
export async function traceFlow(spans: Span[]): Promise<SavedFlow> {
  known.clear();
  let cached: Promise<EntryPoint[]> | undefined;
  const entries = () => (cached ??= findEntryPoints());
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const services = new Set(spans.map((s) => s.attrs['service.name']).filter(Boolean));
  const sorted = [...spans].sort((a, b) => a.start - b.start);

  const nodeOf = new Map<string, string>(); // spanId → node id
  const nodes = new Map<string, MethodNode & { count: number; total: number }>();
  const edges = new Map<string, CallEdge>();
  const roots: string[] = [];

  for (const s of sorted) {
    const sql = String(s.attrs['db.query.text'] ?? s.attrs['db.statement'] ?? '');
    const svc = services.size > 1 && s.attrs['service.name'] ? `[${s.attrs['service.name']}] ` : '';
    const matched = await spanMethod(s, entries);
    const node = matched
      ? { ...matched, detail: `${svc}${matched.detail}`.trim() }
      : {
          id: `span:${s.attrs['service.name'] ?? ''}:${s.name}:${sql}`, // one box per distinct query/call
          name: s.name,
          detail: `${svc}${s.attrs['db.system.name'] ?? s.attrs['db.system'] ?? s.attrs['server.address'] ?? (svc ? '' : s.attrs['service.name']) ?? ''}`.trim(),
          uri: '',
          range: { start: 0, end: 0 },
          code: sql,
          external: false,
          isInterface: false,
          spanOnly: true,
        };
    const entry = nodes.get(node.id) ?? { ...node, count: 0, total: 0 };
    nodes.set(node.id, entry);
    nodeOf.set(s.spanId, node.id);

    const parentSpan = byId.get(s.parentId);
    const parent = parentSpan ? nodeOf.get(s.parentId) : undefined;
    if (!parent) roots.push(node.id);
    // A span inside the same method as its parent (e.g. HTTP server span + controller action) is merged, not counted twice.
    if (parent === node.id) continue;
    entry.count++;
    entry.total += s.end - s.start;
    const crossSvc = !!(parentSpan && s.attrs['service.name'] && parentSpan.attrs['service.name'] !== s.attrs['service.name']);
    if (parent) edges.set(`${parent}->${node.id}`, { from: parent, to: node.id, callSiteLines: [], viaHttp: crossSvc || undefined });
  }

  return {
    root: roots[0],
    nodes: [...nodes.values()].map(({ count, total, ...n }) => ({ ...n, timing: `${count > 1 ? `×${count} · ` : ''}${ms(total)}` })),
    edges: [...edges.values()],
    expanded: [...new Set([...edges.values()].map((e) => e.from))],
    pinned: roots.slice(1),
  };
}

export const dotnetSetup = `// FlowLens recording setup for ASP.NET Core (Development only).
// dotnet add package OpenTelemetry.Extensions.Hosting
// dotnet add package OpenTelemetry.Instrumentation.AspNetCore
// dotnet add package OpenTelemetry.Instrumentation.Http
// dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol
// SQL boxes — EF Core: dotnet add package OpenTelemetry.Instrumentation.EntityFrameworkCore --prerelease
//             Postgres: dotnet add package Npgsql.OpenTelemetry (then .AddNpgsql() instead)

// Top of Program.cs:
//   using MediatR; using OpenTelemetry.Resources; using OpenTelemetry.Trace;

// Program.cs, after builder is created:
if (builder.Environment.IsDevelopment())
    builder.Services.AddOpenTelemetry()
        .ConfigureResource(r => r.AddService(builder.Environment.ApplicationName))
        .WithTracing(t => t
            .AddSource("FlowLens")
            .AddAspNetCoreInstrumentation()
            .AddHttpClientInstrumentation() // links calls into other microservices that also export to :4318
            .AddEntityFrameworkCoreInstrumentation()
            .AddOtlpExporter(o =>
            {
                o.Endpoint = new Uri("http://localhost:4318/v1/traces");
                o.Protocol = OpenTelemetry.Exporter.OtlpExportProtocol.HttpProtobuf;
            }));

// MediatR: one span per handler, so recordings show controller → handler → services → SQL.
builder.Services.AddTransient(typeof(IPipelineBehavior<,>), typeof(FlowLensBehavior<,>));

// End of Program.cs (after app.Run()) or its own file:
public sealed class FlowLensBehavior<TRequest, TResponse> : IPipelineBehavior<TRequest, TResponse> where TRequest : notnull
{
    static readonly System.Diagnostics.ActivitySource Source = new("FlowLens");

    public async Task<TResponse> Handle(TRequest request, RequestHandlerDelegate<TResponse> next, CancellationToken ct)
    {
        using var span = Source.StartActivity(typeof(TRequest).Name);
        span?.SetTag("code.function", "Handle");
        span?.SetTag("code.namespace", typeof(TRequest).Name + "Handler"); // assumes the XHandler naming convention
        return await next();
    }
}
`;

export const goSetup = `// FlowLens recording setup for Go (dev only).
// go get go.opentelemetry.io/otel go.opentelemetry.io/otel/sdk go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp

import (
	"context"
	"runtime"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// In main(): defer setupFlowLens(ctx)(ctx)
func setupFlowLens(ctx context.Context) func(context.Context) error {
	exp, err := otlptracehttp.New(ctx, otlptracehttp.WithEndpoint("localhost:4318"), otlptracehttp.WithInsecure())
	if err != nil {
		panic(err)
	}
	tp := sdktrace.NewTracerProvider(sdktrace.WithBatcher(exp))
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(propagation.TraceContext{}) // links calls into other services
	return tp.Shutdown
}

// Incoming requests:  http.ListenAndServe(":8080", otelhttp.NewHandler(mux, "server"))
// Outgoing requests:  client := &http.Client{Transport: otelhttp.NewTransport(http.DefaultTransport)}

// One box per function: first line of any function you want to see,
//   ctx, span := flowSpan(ctx); defer span.End()
func flowSpan(ctx context.Context) (context.Context, trace.Span) {
	pc, file, line, _ := runtime.Caller(1)
	ctx, span := otel.Tracer("flowlens").Start(ctx, runtime.FuncForPC(pc).Name())
	span.SetAttributes(attribute.String("code.filepath", file), attribute.Int("code.lineno", line))
	return ctx, span
}
`;

export const nodeSetup = `# FlowLens recording setup for Node.js (Express, Fastify, Nest, Koa, pg, mysql, mongodb, http… — no code changes).
npm install --save-dev @opentelemetry/auto-instrumentations-node

# Start your app with:
OTEL_SERVICE_NAME=my-api OTEL_NODE_RESOURCE_DETECTORS=env,host,os \\
OTEL_TRACES_EXPORTER=otlp OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none \\
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 \\
node --require @opentelemetry/auto-instrumentations-node/register server.js

# TypeScript / ESM: NODE_OPTIONS="--require @opentelemetry/auto-instrumentations-node/register" npm run dev
`;

export const traceLabel = (spans: Span[]) => {
  const root = spans.reduce((a, b) => (a.start <= b.start ? a : b));
  return { label: root.name, description: `${spans.length} spans · ${ms(root.end - root.start)}`, detail: new Date(root.start / 1000).toLocaleTimeString() };
};
