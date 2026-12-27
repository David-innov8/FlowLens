import * as vscode from 'vscode';
import { findEntryPoints, resolveEntry, type EntryPoint } from './entrypoints';
import { expand, known, localFile, methodAt, methodKinds } from './graph';
import { paintRun } from './maps';
import type { Span } from './otlp';
import type { CallEdge, MethodNode, SavedFlow, Step } from './types';

const ms = (micros: number) => `${(micros / 1000).toFixed(1)} ms`;
const norm = (route: string) => route.toLowerCase().replace(/\/+/g, '/').replace(/\/$/, '');

/** Finds the method a span ran in: code.* attributes first, then function name, then HTTP route → entry point. */
async function spanMethod(s: Span, entries: () => Promise<EntryPoint[]>, foreign: boolean): Promise<MethodNode | undefined> {
  const a = s.attrs;
  const file = a['code.filepath'] ?? a['code.file.path'];
  const line = Number(a['code.lineno'] ?? a['code.line.number'] ?? 0);
  const uri = file ? await localFile(String(file)) : undefined;
  if (uri && line) return methodAt(uri, line - 1);
  if (foreign) return; // another service: only its own files map to code here, never a same-named method or route of this project

  const qualified = String(a['code.function'] ?? a['code.function.name'] ?? '');
  if (qualified) {
    const fn = qualified.split('.').pop()!;
    const owner = String(a['code.namespace'] ?? qualified.split('.').slice(0, -1).join('.')).split('.').pop() ?? '';
    const named = new RegExp(`(^|[.\\s)])${fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\(|$)`);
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

// "SELECT … FROM "Items" …" → "SELECT Items" (drivers name SQL spans after the database, e.g. "UNKNOWN" or "main").
const sqlName = (sql: string) => {
  const verb = sql.match(/^\s*(\w+)/)?.[1].toUpperCase();
  const table = sql.match(/\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\s+[`"[]?([\w.]+)/i)?.[1];
  return verb && (table ? `${verb} ${table}` : verb);
};

export const isSql = (s: Span) => !!(s.attrs['db.query.text'] ?? s.attrs['db.statement']);
const outgoingHttp = (s: Span) => s.attrs['url.full'] !== undefined || (s.attrs['http.url'] !== undefined && s.attrs['http.route'] === undefined);

/**
 * Turns recorded runs of a request into a diagram: span → method box, parent span → child span = arrow.
 * Several runs are averaged. `baseline` (box name → ms from an earlier run) adds "+3.1 ms" style differences.
 */
export async function traceFlow(runs: Span[][], baseline?: Map<string, number>): Promise<SavedFlow> {
  known.clear();
  let cached: Promise<EntryPoint[]> | undefined;
  const entries = () => (cached ??= findEntryPoints());
  // inCalls: time of the SQL/HTTP calls below a method that has no span of its own (found via the call stack).
  type Acc = { count: number; total: number; self: number; inCalls: number; min: number; max: number; warn: Set<string>; failed: Set<number>; message: string };
  const nodes = new Map<string, MethodNode & Acc>();
  const track = (node: MethodNode) => {
    const entry = nodes.get(node.id) ?? { ...node, count: 0, total: 0, self: 0, inCalls: 0, min: Infinity, max: 0, warn: new Set<string>(), failed: new Set<number>(), message: '' };
    nodes.set(node.id, entry);
    return entry;
  };
  const edges = new Map<string, CallEdge>();
  const roots: string[] = [];
  // Playback uses the typical run: the median by total duration.
  const span = (spans: Span[]) => Math.max(...spans.map((s) => s.end)) - Math.min(...spans.map((s) => s.start));
  const median = runs.indexOf([...runs].sort((a, b) => span(a) - span(b))[Math.floor(runs.length / 2)]);
  const timeline: Step[] = [];
  let sqlMin = Infinity; // fastest SQL query, µs

  for (const [run, spans] of runs.entries()) {
    const t0 = Math.min(...spans.map((s) => s.start));
    const byId = new Map(spans.map((s) => [s.spanId, s]));
    const services = new Set(spans.map((s) => s.attrs['service.name']).filter(Boolean));
    const home = spans.find((s) => !byId.has(s.parentId))?.attrs['service.name']; // the service that got the request
    const nodeOf = new Map<string, string>(); // spanId → node id
    const pathOf = new Map<string, string[]>(); // spanId → node ids from its parent span down to the method that made the call
    const perRun = new Map<string, number>(); // node id → spans in this run

    for (const s of [...spans].sort((a, b) => a.start - b.start)) {
      const sql = String(s.attrs['db.query.text'] ?? s.attrs['db.statement'] ?? '');
      const svc = services.size > 1 && s.attrs['service.name'] ? `[${s.attrs['service.name']}] ` : '';
      const matched = await spanMethod(s, entries, services.size > 1 && s.attrs['service.name'] !== home);
      const node = matched
        ? { ...matched, detail: `${svc}${matched.detail}`.trim() }
        : {
            id: `span:${s.attrs['service.name'] ?? ''}:${s.name}:${sql}`, // one box per distinct query/call
            name: (sql && sqlName(sql)) || s.name,
            detail: `${svc}${s.attrs['db.system.name'] ?? s.attrs['db.system'] ?? s.attrs['server.address'] ?? (svc ? '' : s.attrs['service.name']) ?? ''}`.trim(),
            uri: '',
            range: { start: 0, end: 0 },
            code: sql || String(s.attrs['url.full'] ?? ''),
            external: false,
            isInterface: false,
            spanOnly: true,
          };
      const entry = track(node);
      nodeOf.set(s.spanId, node.id);
      if (s.error) {
        entry.failed.add(run);
        entry.message = s.error;
      }
      if (run === median) timeline.push({ id: node.id, start: (s.start - t0) / 1000, end: (s.end - t0) / 1000, ...(s.error && { error: true }) });
      // Own time = time not spent in child spans (children may overlap, so never below 0).
      const inChildren = spans.filter((c) => c.parentId === s.spanId).reduce((t, c) => t + c.end - c.start, 0);
      entry.self += Math.max(0, s.end - s.start - inChildren);

      const parentSpan = byId.get(s.parentId);
      const parent = parentSpan ? nodeOf.get(s.parentId) : undefined;
      if (!parent && run === 0) roots.push(node.id);
      // A span inside the same method as its parent (e.g. HTTP server span + controller action) is merged, not counted twice.
      if (parent === node.id) continue;
      entry.count++;
      entry.total += s.end - s.start;
      entry.min = Math.min(entry.min, s.end - s.start);
      entry.max = Math.max(entry.max, s.end - s.start);
      perRun.set(node.id, (perRun.get(node.id) ?? 0) + 1);
      const crossSvc = !!(parentSpan && s.attrs['service.name'] && parentSpan.attrs['service.name'] !== s.attrs['service.name']);
      // The .NET hook sends the app's call stack with each SQL/HTTP call: add the methods between the parent span and the call.
      let from = parent;
      if (sql) sqlMin = Math.min(sqlMin, s.end - s.start);
      pathOf.set(s.spanId, parent ? [parent] : []);
      if (parent && s.attrs['flowlens.stack']) {
        const chain: MethodNode[] = [];
        for (const frame of String(s.attrs['flowlens.stack']).split('\n').slice(0, 30)) {
          const at = frame.lastIndexOf(':');
          const uri = await localFile(frame.slice(0, at));
          const m = uri && (await methodAt(uri, Number(frame.slice(at + 1)) - 1));
          if (m && m.id !== chain.at(-1)?.id && m.id !== node.id) chain.push(m);
        }
        for (const m of chain.slice(chain.findIndex((c) => c.id === parent) + 1)) {
          track(m).inCalls += s.end - s.start;
          edges.set(`${from}->${m.id}`, { from: from!, to: m.id, callSiteLines: [] });
          from = m.id;
          pathOf.get(s.spanId)!.push(m.id);
        }
      }
      if (from) edges.set(`${from}->${node.id}`, { from, to: node.id, callSiteLines: [], viaHttp: crossSvc || undefined });
    }
    // Different SQL queries / HTTP calls from one parent that ran strictly one after another: warn on the deepest method they share.
    for (const kind of ['SQL queries', 'outgoing HTTP calls']) {
      const calls = spans.filter((c) => (kind === 'SQL queries' ? isSql(c) : outgoingHttp(c)) && pathOf.get(c.spanId)?.length);
      for (const parentId of new Set(calls.map((c) => c.parentId))) {
        const seq = calls.filter((c) => c.parentId === parentId).sort((a, b) => a.start - b.start);
        const names = [...new Set(seq.map((c) => nodes.get(nodeOf.get(c.spanId)!)!.name))];
        if (new Set(seq.map((c) => nodeOf.get(c.spanId))).size < 2 || !seq.every((c, i) => i === 0 || c.start >= seq[i - 1].end)) continue;
        const paths = seq.map((c) => pathOf.get(c.spanId)!);
        let i = 0;
        while (i < paths[0].length && paths.every((p) => p[i] === paths[0][i])) i++;
        nodes.get(paths[0][i - 1])!.warn.add(
          `${seq.length} ${kind} ran one after another (${names.join(', ')}) — ` +
            (kind === 'SQL queries'
              ? 'could they be one query, or run at the same time? (EF Core: one DbContext runs one query at a time — combine them, or use IDbContextFactory for parallel queries.)'
              : 'could they run in parallel?'),
        );
      }
    }
    for (const [id, n] of perRun) {
      const node = nodes.get(id)!;
      if (n >= 3 && node.spanOnly) node.warn.add(`Ran ${n}× in one request — an N+1 query/call? Try loading everything in one go.`);
    }
  }

  // A nearby database answers simple queries in a few ms; when even the fastest takes 30+ ms, it is mostly network.
  if (roots[0] && sqlMin >= 30_000 && sqlMin !== Infinity)
    nodes.get(roots[0])!.warn.add(
      `Even the fastest SQL query took ${Math.round(sqlMin / 1000)} ms — the database looks far away (other machine, VPN or SSH tunnel). These times are mostly network and may be much lower in production; fewer round trips help most.`,
    );
  const maxSelf = Math.max(1, ...[...nodes.values()].map((n) => n.self));
  const callers = new Set([...edges.values()].map((e) => e.from));
  return {
    root: roots[0],
    nodes: [...nodes.values()].map(({ count, total, self, inCalls, min, max, warn, failed, message, ...n }) => {
      const avg = (count ? total : inCalls) / runs.length / 1000;
      const times = +(count / runs.length).toFixed(1);
      const before = baseline?.get(n.name);
      const diff = before === undefined ? '' : ` (${avg >= before ? '+' : ''}${(avg - before).toFixed(1)})`;
      const round = (micros: number) => +(micros / 1000).toFixed(1);
      // Own code time of a box with calls below it, e.g. password hashing in a login handler.
      const own = count && callers.has(n.id) && self ? ` · ${round(self / runs.length)} ms in code` : '';
      return {
        ...n,
        timing: `${times > 1 ? `×${times} · ` : ''}${avg.toFixed(1)} ms${diff}${runs.length > 1 ? ' avg' : ''}${count ? own : ' in SQL/HTTP'}`,
        heat: self / maxSelf,
        warnings: warn.size ? [...warn] : undefined,
        error: failed.size ? `${runs.length > 1 ? `${failed.size} of ${runs.length} runs failed: ` : ''}${message}` : undefined,
        stats: count ? { calls: times, avg: round(total / count), min: round(min), max: round(max) } : undefined,
      };
    }),
    edges: [...edges.values()],
    expanded: [...new Set([...edges.values()].map((e) => e.from))],
    pinned: roots.slice(1),
    timeline,
  };
}

/** Shared with MCP so agents can see why auto-record is off. */
export const attachState = { on: false, reason: '' };

const libraryOnly = (text: string) =>
  /Sdk\s*=\s*"Microsoft\.NET\.Sdk"/.test(text) &&
  !/Sdk\s*=\s*"Microsoft\.NET\.Sdk\.Web"/.test(text) &&
  !/<OutputType>\s*(Exe|WinExe)\s*</i.test(text);

/** FlowLens's .NET hook is built for .NET 8+; an app or SDK on an older runtime would fail to start with it. Class libraries are ignored. */
export function hookBlocker(csprojs: string[], globalJson = '') {
  const sdk = Number(globalJson.match(/"version"\s*:\s*"(\d+)\./)?.[1]);
  if (sdk < 8) return `global.json pins .NET SDK ${sdk}`;
  const old = csprojs
    .filter((text) => !libraryOnly(text))
    .flatMap((text) => [...text.matchAll(/<TargetFrameworks?>([^<]+)</g)].flatMap((m) => m[1].split(';')))
    .find((tfm) => /^\s*(netcoreapp|net[5-7]\.)/.test(tfm));
  if (old) return `a project targets ${old.trim()}`;
}

/** Average ms per box name, for comparing the next run against this one. */
export const timings = (flow: SavedFlow) => new Map(flow.nodes.map((n) => [n.name, Number(n.timing?.match(/([\d.]+) ms/)?.[1] ?? 0)]));

/** Code map after a run: the method tree, with this request's timings and SQL on the methods that ran. */
export async function codeWithRun(root: MethodNode, request: SavedFlow): Promise<SavedFlow> {
  const want = new Set([root.id, ...request.nodes.filter((n) => !n.spanOnly).map((n) => n.id)]);
  const nodes = new Map<string, MethodNode>([[root.id, root]]);
  const edges = new Map<string, CallEdge>();
  const expanded: string[] = [];
  const queue = [root.id];
  const take = async (id: string) => {
    if (expanded.includes(id) || nodes.get(id)?.spanOnly || nodes.get(id)?.isInterface) return;
    const added = await expand(id);
    expanded.push(id);
    for (const n of added.nodes) nodes.set(n.id, n);
    for (const e of added.edges) edges.set(`${e.from}->${e.to}`, e);
    for (const n of added.nodes) if (want.has(n.id)) queue.push(n.id);
  };
  while (queue.length) await take(queue.shift()!);
  for (const id of want) if (!expanded.includes(id)) {
    if (!nodes.has(id)) {
      const n = request.nodes.find((x) => x.id === id);
      if (n) nodes.set(id, n);
    }
    await take(id);
  }
  return paintRun(root.id, { nodes: [...nodes.values()], edges: [...edges.values()], expanded }, request);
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

export const dockerDotnetSetup = `# FlowLens recording for a .NET app in Docker (the editor hook cannot load inside the container).
# 1. FlowLens: set "flowlens.recording.host" to "0.0.0.0" and "flowlens.recording.token" to 16+ characters.
# 2. docker compose: extra_hosts: ["host.docker.internal:host-gateway"]
# 3. Start recording in the editor, then run the container with OpenTelemetry pointed at the host:

dotnet add package OpenTelemetry.Extensions.Hosting
dotnet add package OpenTelemetry.Instrumentation.AspNetCore
dotnet add package OpenTelemetry.Instrumentation.Http
dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol

# Program.cs (Development):
builder.Services.AddOpenTelemetry().WithTracing(t => t
    .AddAspNetCoreInstrumentation()
    .AddHttpClientInstrumentation()
    .AddOtlpExporter(o =>
    {
        o.Endpoint = new Uri("http://host.docker.internal:4318/v1/traces");
        o.Protocol = OpenTelemetry.Exporter.OtlpExportProtocol.HttpProtobuf;
        o.Headers = "x-flowlens-token=PASTE_TOKEN_HERE";
    }));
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

/** xUnit test that runs the whole API in memory with everyone allowed in, so any endpoint can be recorded. */
export const inMemoryTest = (verb = 'GET', path = '/api/your-endpoint', body = '') => {
  const safeVerb = verb.replace(/[^A-Za-z]/g, '').toUpperCase() || 'GET';
  const safePath = path.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
  const quotes = '"'.repeat(Math.max(3, ...[...body.matchAll(/"+/g)].map((m) => m[0].length + 1)));
  return `// FlowLens in-memory run for ASP.NET Core: no server, no real login, nothing changes in your app.
// dotnet new xunit -n Api.FlowRuns && cd Api.FlowRuns
// dotnet add reference ../Api/Api.csproj && dotnet add package Microsoft.AspNetCore.Mvc.Testing --version "10.*"   (your .NET version: 8.*, 9.*, …)
// .NET 9 or older: add  public partial class Program { }  at the end of the API's Program.cs.
// Start "FlowLens: Start Recording", then: dotnet test  → "FlowLens: Show Recorded Request".
using System.Security.Claims;
using System.Text;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Authorization.Policy;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

public class FlowLensRuns(WebApplicationFactory<Program> factory) : IClassFixture<WebApplicationFactory<Program>>
{
    [Fact]
    public async Task Run()
    {
        var client = factory.WithWebHostBuilder(b =>
        {
            b.UseEnvironment("Development"); // FlowLens records this if the test is started from the editor (or Copy Recording Setup)
            b.ConfigureServices(s =>
            {
                s.AddSingleton<IPolicyEvaluator, AllowEveryone>();
                // Swap anything that needs real infrastructure here, e.g. an in-memory database.
            });
        }).CreateClient();

        for (var i = 0; i < 10; i++)
        {
            var response = await client.SendAsync(new HttpRequestMessage(new HttpMethod("${safeVerb}"), "${safePath}")${
              body ? ` { Content = new StringContent(${quotes}\n${body}\n${quotes}, Encoding.UTF8, "application/json") }` : ''
            });
            Console.WriteLine($"{(int)response.StatusCode} {await response.Content.ReadAsStringAsync()}");
        }
    }
}

// Every request is "test-user" and passes every [Authorize] policy. Lives only in this test project.
public class AllowEveryone : IPolicyEvaluator
{
    static readonly ClaimsPrincipal User = new(new ClaimsIdentity(
        [new Claim(ClaimTypes.NameIdentifier, "test-user"), new Claim("sub", "test-user"), new Claim(ClaimTypes.Name, "test-user"), new Claim(ClaimTypes.Role, "Admin")],
        "FlowLens"));

    public Task<AuthenticateResult> AuthenticateAsync(AuthorizationPolicy policy, HttpContext context)
    {
        context.User = User;
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(User, "FlowLens")));
    }

    public Task<PolicyAuthorizationResult> AuthorizeAsync(AuthorizationPolicy policy, AuthenticateResult authenticationResult, HttpContext context, object? resource) =>
        Task.FromResult(PolicyAuthorizationResult.Success());
}
`;
};

export const traceLabel = (spans: Span[]) => {
  const root = spans.reduce((a, b) => (a.start <= b.start ? a : b));
  return { label: root.name, description: `${spans.length} spans · ${ms(root.end - root.start)}`, detail: new Date(root.start / 1000).toLocaleTimeString() };
};
