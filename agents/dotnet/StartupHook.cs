using System.Collections.Concurrent;
using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;

// .NET runs this before the app's Main when DOTNET_STARTUP_HOOKS points at this DLL (FlowLens sets it in the editor's
// terminals and debug sessions). It records requests, SQL and outgoing HTTP and sends them to FlowLens as OTLP JSON.
// It must never break the app: every entry point swallows its own errors.
public static class StartupHook
{
    public static void Initialize()
    {
        try { Recorder.Start(); } catch { }
    }
}

sealed class Span
{
    public string TraceId = "", SpanId = "", ParentId = "", Name = "";
    public DateTime Start, End;
    public List<KeyValuePair<string, object?>> Tags = [];
    public string? Error;
}

sealed class Observer<T>(Action<T> next) : IObserver<T>
{
    public void OnNext(T value) { try { next(value); } catch { } }
    public void OnError(Exception error) { }
    public void OnCompleted() { }
}

static class Recorder
{
    // The SDK, build and editor tools inherit the variable too; they are not the app.
    static readonly Regex Tool = new(@"^(dotnet|dotnet-.+|ef|MSBuild|csc|vbc|VBCSCompiler|rzls|GetDocument\.Insider|NuGet\..+|vstest\.console|Microsoft\.(Build|CodeAnalysis|DotNet|NET|VisualStudio)\..+)$");
    static readonly ConcurrentQueue<Span> Queue = new();
    static readonly ConcurrentDictionary<string, bool> AppFile = new();
    static readonly ConcurrentDictionary<Guid, Span> Commands = new();
    static readonly AsyncLocal<int> EfDepth = new();
    static string host = "", path = "/v1/traces", service = "";
    static int port;
    static Timer? timer;
    static string hookId = "";
    static long lastSearch;

    public static void Start()
    {
        var endpoint = Environment.GetEnvironmentVariable("FLOWLENS_ENDPOINT");
        service = Assembly.GetEntryAssembly()?.GetName().Name ?? "";
        if (string.IsNullOrEmpty(endpoint) || Tool.IsMatch(service)) return;
        var uri = new Uri(endpoint);
        if (uri.Scheme != Uri.UriSchemeHttp || uri.Host is not ("127.0.0.1" or "localhost" or "::1") || uri.Port <= 0) return;
        if (uri.AbsolutePath.IndexOfAny(['\r', '\n', ' ', '\t']) >= 0) return;
        (host, port) = (uri.Host, uri.Port);
        if (uri.AbsolutePath.Length > 1)
        {
            path = $"{uri.AbsolutePath.TrimEnd('/')}/v1/traces";
            hookId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(uri.AbsolutePath.Trim('/'))))[..16].ToLowerInvariant();
        }

        ActivitySource.AddActivityListener(new ActivityListener
        {
            ShouldListenTo = s => !s.Name.StartsWith("Experimental."),
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStarted = a => { if (a.Kind == ActivityKind.Client) a.SetTag("flowlens.stack", Stack()); },
            ActivityStopped = a => { if (Queue.Count < 5000) Queue.Enqueue(FromActivity(a)); },
        });
        DiagnosticListener.AllListeners.Subscribe(new Observer<DiagnosticListener>(l =>
        {
            if (l.Name == "Microsoft.AspNetCore")
                l.Subscribe(new Observer<KeyValuePair<string, object?>>(AspNet), n => n.StartsWith("Microsoft.AspNetCore.Hosting.HttpRequestIn") || n.EndsWith("UnhandledException"));
            if (l.Name == "HttpHandlerDiagnosticListener")
                l.Subscribe(new Observer<KeyValuePair<string, object?>>(HttpOut), n => n.StartsWith("System.Net.Http.HttpRequestOut"));
            if (l.Name == "Microsoft.EntityFrameworkCore")
                l.Subscribe(new Observer<KeyValuePair<string, object?>>(EfCore), n => n.EndsWith("CommandExecuting") || n.EndsWith("CommandExecuted") || n.EndsWith("CommandError"));
            if (l.Name is "SqlClientDiagnosticListener" or "Microsoft.Data.SqlClient")
                l.Subscribe(new Observer<KeyValuePair<string, object?>>(SqlClient), n => n.Contains("WriteCommand"));
        }));
        timer = new Timer(_ => Flush(), null, 500, 500);
        AppDomain.CurrentDomain.ProcessExit += (_, _) => Flush();
    }

    static object? Prop(object? o, string name) => o?.GetType().GetProperty(name)?.GetValue(o);

    /// <summary>App source lines on the current call stack, outermost first: "path:line" per line.</summary>
    static string Stack()
    {
        var lines = new List<string>();
        foreach (var f in new StackTrace(true).GetFrames())
        {
            var file = f.GetFileName();
            if (file is null || f.GetFileLineNumber() == 0 || !AppFile.GetOrAdd(file, File.Exists)) continue;
            lines.Add($"{file}:{f.GetFileLineNumber()}");
            if (lines.Count == 20) break;
        }
        lines.Reverse();
        return string.Join('\n', lines);
    }

    static Span FromActivity(Activity a) => new()
    {
        TraceId = a.TraceId.ToHexString(),
        SpanId = a.SpanId.ToHexString(),
        ParentId = a.ParentSpanId == default ? "" : a.ParentSpanId.ToHexString(),
        Name = a.DisplayName,
        Start = a.StartTimeUtc,
        End = a.StartTimeUtc + a.Duration,
        Tags = a.TagObjects.ToList(),
        Error = a.Status != ActivityStatusCode.Error ? null
            : a.StatusDescription ?? a.Events.FirstOrDefault(e => e.Name == "exception").Tags?.FirstOrDefault(t => t.Key == "exception.message").Value as string ?? "error",
    };

    /// <summary>Request method, route and status on the request span (.NET 8 doesn't add them itself).</summary>
    static void AspNet(KeyValuePair<string, object?> e)
    {
        if (e.Key.EndsWith("UnhandledException"))
        {
            var failed = (Prop(e.Value, "httpContext") as HttpContext)?.Features.Get<IHttpActivityFeature>()?.Activity;
            failed?.SetStatus(ActivityStatusCode.Error, (Prop(e.Value, "exception") as Exception)?.Message);
            return;
        }
        if (e.Key != "Microsoft.AspNetCore.Hosting.HttpRequestIn.Stop" || e.Value is not HttpContext c) return;
        if (c.Features.Get<IHttpActivityFeature>()?.Activity is not { } a) return;
        var route = (c.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText;
        a.SetTag("http.request.method", c.Request.Method);
        a.SetTag("url.path", c.Request.Path.Value);
        a.SetTag("http.response.status_code", c.Response.StatusCode);
        if (route is not null) a.SetTag("http.route", route);
        a.DisplayName = $"{c.Request.Method} {route ?? c.Request.Path.Value}";
        if (c.Response.StatusCode >= 500 && a.Status != ActivityStatusCode.Error) a.SetStatus(ActivityStatusCode.Error, $"HTTP {c.Response.StatusCode}");
    }

    /// <summary>URL and status on outgoing HTTP spans (.NET 8 doesn't add them itself).</summary>
    static void HttpOut(KeyValuePair<string, object?> e)
    {
        if (e.Key != "System.Net.Http.HttpRequestOut.Stop" || Activity.Current is not { } a) return;
        if (Prop(e.Value, "Request") is HttpRequestMessage { RequestUri: { } u } req)
        {
            a.SetTag("http.request.method", req.Method.Method);
            a.SetTag("url.full", $"{u.Scheme}://{u.Authority}{u.AbsolutePath}");
            a.DisplayName = $"{req.Method} {u.Host}{u.AbsolutePath}";
        }
        if (Prop(e.Value, "Response") is HttpResponseMessage res)
        {
            a.SetTag("http.response.status_code", (int)res.StatusCode);
            if ((int)res.StatusCode >= 500) a.SetStatus(ActivityStatusCode.Error, $"HTTP {(int)res.StatusCode}");
        }
        else a.SetStatus(ActivityStatusCode.Error, "no response");
    }

    /// <summary>EF Core commands as SQL spans, for providers without their own (Npgsql has one).</summary>
    static void EfCore(KeyValuePair<string, object?> e)
    {
        if (Prop(e.Value, "CommandId") is not Guid id) return;
        if (e.Key.EndsWith("CommandExecuting"))
        {
            EfDepth.Value++;
            if (Prop(e.Value, "Command") is not DbCommand cmd || cmd.GetType().Namespace?.StartsWith("Npgsql") == true) return;
            if (Commands.Count >= 1000) Commands.Clear();
            var parent = Activity.Current;
            Commands[id] = new Span
            {
                TraceId = (parent?.TraceId ?? ActivityTraceId.CreateRandom()).ToHexString(),
                SpanId = ActivitySpanId.CreateRandom().ToHexString(),
                ParentId = parent?.SpanId.ToHexString() ?? "",
                Name = cmd.Connection?.Database is { Length: > 0 } db ? db : "SQL",
                Start = DateTime.UtcNow,
                Tags = [new("db.query.text", cmd.CommandText), new("db.system", cmd.GetType().Namespace), new("flowlens.stack", Stack())],
            };
        }
        else if (Commands.TryRemove(id, out var s))
        {
            s.End = DateTime.UtcNow;
            if (e.Key.EndsWith("CommandError")) s.Error = (Prop(e.Value, "Exception") as Exception)?.Message ?? "error";
            if (Queue.Count < 5000) Queue.Enqueue(s);
        }
        if (!e.Key.EndsWith("CommandExecuting") && EfDepth.Value > 0) EfDepth.Value--;
    }

    /// <summary>Dapper and raw SqlCommand: SQL Server client events (EF Core already records its own).</summary>
    static void SqlClient(KeyValuePair<string, object?> e)
    {
        if (EfDepth.Value > 0 || Prop(e.Value, "OperationId") is not Guid id) return;
        if (e.Key.Contains("Before"))
        {
            if (Prop(e.Value, "Command") is not DbCommand cmd) return;
            if (Commands.Count >= 1000) Commands.Clear();
            var parent = Activity.Current;
            Commands[id] = new Span
            {
                TraceId = (parent?.TraceId ?? ActivityTraceId.CreateRandom()).ToHexString(),
                SpanId = ActivitySpanId.CreateRandom().ToHexString(),
                ParentId = parent?.SpanId.ToHexString() ?? "",
                Name = cmd.Connection?.Database is { Length: > 0 } db ? db : "SQL",
                Start = DateTime.UtcNow,
                Tags = [new("db.query.text", cmd.CommandText), new("db.system", "mssql"), new("flowlens.stack", Stack())],
            };
        }
        else if (Commands.TryRemove(id, out var s))
        {
            s.End = DateTime.UtcNow;
            if (e.Key.Contains("Error")) s.Error = (Prop(e.Value, "Exception") as Exception)?.Message ?? "error";
            if (Queue.Count < 5000) Queue.Enqueue(s);
        }
    }

    static readonly object Sending = new();

    static void Flush()
    {
        if (Queue.IsEmpty || !Monitor.TryEnter(Sending)) return;
        try
        {
            var spans = new List<Span>();
            while (spans.Count < 1000 && Queue.TryDequeue(out var s)) spans.Add(s);
            var body = Json(spans);
            if (Post(port, body) || hookId == "" || Environment.TickCount64 - lastSearch < 5000) return;
            lastSearch = Environment.TickCount64;
            // The editor window reloaded on another port: find the one that owns this recorder's key.
            var home = Environment.GetEnvironmentVariable("FLOWLENS_HOME") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".flowlens");
            foreach (var file in Directory.GetFiles(Path.Combine(home, "windows"), "*.json"))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(file));
                if (!doc.RootElement.TryGetProperty("hook", out var id) || id.GetString() != hookId) continue;
                var moved = doc.RootElement.GetProperty("port").GetInt32();
                if (moved != port && moved is > 0 and < 65536 && Post(moved, body)) { port = moved; return; }
            }
        }
        catch { } // FlowLens not recording: drop
        finally { Monitor.Exit(Sending); }
    }

    // A raw socket instead of HttpClient, so sending never shows up as an outgoing call in the recording.
    static bool Post(int to, byte[] body)
    {
        try
        {
            using var tcp = new TcpClient { SendTimeout = 2000, ReceiveTimeout = 2000 };
            tcp.Connect(host, to);
            using var stream = tcp.GetStream();
            stream.Write(Encoding.ASCII.GetBytes(
                $"POST {path} HTTP/1.1\r\nHost: {host}:{to}\r\nContent-Type: application/json\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n"));
            stream.Write(body);
            var status = new byte[12]; // "HTTP/1.1 200"
            return stream.ReadAtLeast(status, 12, false) == 12 && status[9] == '2';
        }
        catch { return false; }
    }

    static string Nanos(DateTime t) => ((t - DateTime.UnixEpoch).Ticks * 100).ToString(CultureInfo.InvariantCulture);

    static byte[] Json(List<Span> spans)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteStartArray("resourceSpans");
            w.WriteStartObject();
            w.WriteStartObject("resource");
            w.WriteStartArray("attributes");
            Attr(w, "service.name", service);
            w.WriteEndArray();
            w.WriteEndObject();
            w.WriteStartArray("scopeSpans");
            w.WriteStartObject();
            w.WriteStartArray("spans");
            foreach (var s in spans)
            {
                w.WriteStartObject();
                w.WriteString("traceId", s.TraceId);
                w.WriteString("spanId", s.SpanId);
                w.WriteString("parentSpanId", s.ParentId);
                w.WriteString("name", s.Name);
                w.WriteString("startTimeUnixNano", Nanos(s.Start));
                w.WriteString("endTimeUnixNano", Nanos(s.End));
                w.WriteStartArray("attributes");
                foreach (var (k, v) in s.Tags) if (v is not null) Attr(w, k, v);
                w.WriteEndArray();
                if (s.Error is not null)
                {
                    w.WriteStartObject("status");
                    w.WriteNumber("code", 2);
                    w.WriteString("message", s.Error);
                    w.WriteEndObject();
                }
                w.WriteEndObject();
            }
            w.WriteEndArray();
            w.WriteEndObject();
            w.WriteEndArray();
            w.WriteEndObject();
            w.WriteEndArray();
            w.WriteEndObject();
        }
        return ms.ToArray();
    }

    static void Attr(Utf8JsonWriter w, string key, object value)
    {
        w.WriteStartObject();
        w.WriteString("key", key);
        w.WriteStartObject("value");
        switch (value)
        {
            case bool b: w.WriteBoolean("boolValue", b); break;
            case int or long or short or byte: w.WriteString("intValue", Convert.ToInt64(value).ToString(CultureInfo.InvariantCulture)); break;
            case double or float or decimal: w.WriteNumber("doubleValue", Convert.ToDouble(value)); break;
            default: w.WriteString("stringValue", Convert.ToString(value, CultureInfo.InvariantCulture)); break;
        }
        w.WriteEndObject();
        w.WriteEndObject();
    }
}
