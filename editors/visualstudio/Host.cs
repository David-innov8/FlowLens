using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Threading;
using EnvDTE80;
using EnvDTE90a;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.FindSymbols;
using Microsoft.VisualStudio.LanguageServices;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;
using Newtonsoft.Json.Linq;
using Env = EnvDTE;
using Task = System.Threading.Tasks.Task;

namespace FlowLens;

/// <summary>Answers the same webview messages as the VS Code extension (src/types.ts), using Roslyn and the VS debugger.</summary>
static class Host
{
    public static DTE2 Dte = null!;
    public static VisualStudioWorkspace Ws = null!;
    static WebView2? web;
    static bool loaded;
    static JObject? initial;
    static string lastBreakpoints = "";
    static Env.DebuggerEvents? debuggerEvents; // must stay referenced or VS stops raising the events

    static void Post(JObject msg) => web?.CoreWebView2?.PostWebMessageAsJson(msg.ToString(Newtonsoft.Json.Formatting.None));
    static void Clear() => Post(new JObject { ["type"] = "debug:clear" });
    static void Status(string text) => Dte.StatusBar.Text = "FlowLens: " + text;
    static string UriOf(string path) => new Uri(path).AbsoluteUri;
    static string? SolutionDir => string.IsNullOrEmpty(Dte.Solution?.FullName) ? null : Path.GetDirectoryName(Dte.Solution.FullName);
    static string Dir => SolutionDir ?? Environment.CurrentDirectory;
    static bool InSolution(string path)
    {
        if (SolutionDir == null) return false;
        var full = Path.GetFullPath(path);
        var root = Path.GetFullPath(SolutionDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        return full.StartsWith(root, StringComparison.OrdinalIgnoreCase) || Ws.CurrentSolution.GetDocumentIdsWithFilePath(full).Any();
    }
    static string? SafeFilePath(string rawUri) =>
        Uri.TryCreate(rawUri, UriKind.Absolute, out var u) && u.IsFile && !u.IsUnc && InSolution(u.LocalPath) ? u.LocalPath : null;

    public static void Start()
    {
        debuggerEvents = Dte.Events.DebuggerEvents;
        debuggerEvents.OnEnterBreakMode += (Env.dbgEventReason reason, ref Env.dbgExecutionAction action) => _ = ShowStackAsync();
        debuggerEvents.OnContextChanged += (process, program, thread, frame) => _ = ShowStackAsync();
        debuggerEvents.OnEnterRunMode += reason => Clear();
        debuggerEvents.OnEnterDesignMode += reason => Clear();
        // VS has no "breakpoints changed" event; polling keeps the diagram in sync with the editor.
        var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        timer.Tick += (_, _) => SendBreakpoints();
        timer.Start();
    }

    public static async Task AttachAsync(WebView2 view, string folder)
    {
        web = view;
        var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FlowLens", "WebView2");
        await view.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, data));
        var core = view.CoreWebView2;
        core.SetVirtualHostNameToFolderMapping("flowlens.local", folder, CoreWebView2HostResourceAccessKind.Allow);
        core.NavigationStarting += (_, e) => { if (!e.Uri.StartsWith("https://flowlens.local/", StringComparison.OrdinalIgnoreCase)) e.Cancel = true; };
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.WebMessageReceived += (_, e) =>
        {
            if (e.Source.StartsWith("https://flowlens.local/", StringComparison.OrdinalIgnoreCase))
                _ = HandleAsync(JObject.Parse(e.WebMessageAsJson));
        };
        core.Navigate("https://flowlens.local/host.html");
    }

    public static void Show(JObject msg)
    {
        initial = msg;
        if (loaded) Post(msg);
    }

    static async Task HandleAsync(JObject m)
    {
        try
        {
            switch ((string?)m["type"])
            {
                case "ready":
                    loaded = true;
                    if (initial != null) Post(initial);
                    lastBreakpoints = "";
                    SendBreakpoints();
                    await ShowStackAsync();
                    break;
                case "node:expand":
                    var (nodes, edges) = await ExpandAsync((string)m["id"]!);
                    Post(new JObject { ["type"] = "graph:add", ["nodes"] = new JArray(nodes), ["edges"] = new JArray(edges.Values) });
                    break;
                case "node:open":
                    var id = (string)m["id"]!;
                    var at = id.LastIndexOf('#');
                    if (id.StartsWith("meta:") || at <= 0) break;
                    var targetPath = SafeFilePath(id.Substring(0, at));
                    if (targetPath == null) break;
                    Dte.ItemOperations.OpenFile(targetPath);
                    ((Env.TextSelection)Dte.ActiveDocument.Selection).GotoLine(int.Parse(id.Substring(at + 1)) + 1);
                    break;
                case "breakpoint:toggle":
                    var path = SafeFilePath((string)m["uri"]!);
                    if (path == null) break;
                    var line = (int)m["line"]!;
                    var hits = FileBreakpoints().Where(b => string.Equals(b.File, path, StringComparison.OrdinalIgnoreCase) && b.FileLine == line + 1).ToList();
                    if (hits.Count > 0) hits.ForEach(b => b.Delete());
                    else Dte.Debugger.Breakpoints.Add(File: path, Line: line + 1);
                    SendBreakpoints();
                    break;
                case "flow:save":
                    SaveFlow((JObject)m["flow"]!);
                    break;
                case "flow:mermaid":
                    Clipboard.SetText("```mermaid\n" + Mermaid((JObject)m["flow"]!) + "\n```\n");
                    Status("Mermaid diagram copied — paste it into a PR, issue or Markdown doc.");
                    break;
                case "flow:png":
                    var dataUrl = (string)m["dataUrl"]!;
                    if (!dataUrl.StartsWith("data:image/png;base64,", StringComparison.Ordinal)) break;
                    var png = new SaveFileDialog { InitialDirectory = Dir, FileName = "flow.png", Filter = "Image|*.png" };
                    if (png.ShowDialog() == true) File.WriteAllBytes(png.FileName, Convert.FromBase64String(dataUrl.Substring("data:image/png;base64,".Length)));
                    break;
                case "flow:ai":
                    AskAi((JObject)m["flow"]!, (string)m["mode"]!);
                    break;
            }
        }
        catch (Exception e)
        {
            Status(e.Message);
        }
    }

    public static async System.Threading.Tasks.Task<JObject?> RootAtCaretAsync()
    {
        var doc = Dte.ActiveDocument;
        var solution = Ws.CurrentSolution;
        var rdoc = doc == null ? null : solution.GetDocument(solution.GetDocumentIdsWithFilePath(doc.FullName).FirstOrDefault());
        if (doc == null || rdoc == null)
        {
            Status("open a C# file from this solution and put the cursor on a method.");
            return null;
        }
        var point = ((Env.TextSelection)doc.Selection).ActivePoint;
        var text = await rdoc.GetTextAsync();
        var line = text.Lines[point.Line - 1];
        var model = (await rdoc.GetSemanticModelAsync())!;
        var symbol = await SymbolFinder.FindSymbolAtPositionAsync(model, Math.Min(line.Start + point.LineCharOffset - 1, line.End), Ws);
        var method = symbol is IMethodSymbol s && s.Locations.Any(l => l.IsInSource) ? s : (await MethodAtAsync(solution, doc.FullName, point.Line - 1))?.method;
        if (method == null)
        {
            Status("no method found at the cursor.");
            return null;
        }
        return new JObject { ["type"] = "graph:init", ["node"] = Node((method.ReducedFrom ?? method).OriginalDefinition, solution) };
    }

    static JObject Node(IMethodSymbol m, Solution solution)
    {
        var decl = m.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax();
        var inSolution = decl != null && solution.GetDocumentId(decl.SyntaxTree) != null;
        string uri = "", code = "";
        int start = 0, end = 0;
        if (inSolution)
        {
            var text = decl!.SyntaxTree.GetText();
            var span = text.Lines.GetLinePositionSpan(decl.Span);
            (start, end) = (span.Start.Line, span.End.Line);
            code = string.Join("\n", Enumerable.Range(start, end - start + 1).Select(i => text.Lines[i].ToString()));
            uri = UriOf(decl.SyntaxTree.FilePath);
        }
        return new JObject
        {
            ["id"] = inSolution ? $"{uri}#{start}" : "meta:" + m.ToDisplayString(),
            ["name"] = m.MethodKind == MethodKind.Constructor ? m.ContainingType.Name : m.Name,
            ["detail"] = m.ContainingType?.ToDisplayString() ?? "",
            ["uri"] = uri,
            ["range"] = new JObject { ["start"] = start, ["end"] = end },
            ["code"] = code,
            ["external"] = !inSolution,
            ["isInterface"] = m.ContainingType?.TypeKind == TypeKind.Interface,
        };
    }

    /// <summary>Innermost method/constructor/accessor/local function containing the line.</summary>
    static async System.Threading.Tasks.Task<(IMethodSymbol method, SemanticModel model, SyntaxNode decl)?> MethodAtAsync(Solution solution, string path, int line)
    {
        var doc = solution.GetDocument(solution.GetDocumentIdsWithFilePath(path).FirstOrDefault());
        if (doc == null) return null;
        var text = await doc.GetTextAsync();
        if (line < 0 || line >= text.Lines.Count) return null;
        var l = text.Lines[line];
        var token = (await doc.GetSyntaxRootAsync())!.FindToken(l.Start + l.ToString().Length - l.ToString().TrimStart().Length);
        var decl = token.Parent?.AncestorsAndSelf().FirstOrDefault(n => n is BaseMethodDeclarationSyntax || n is LocalFunctionStatementSyntax || n is AccessorDeclarationSyntax);
        if (decl == null) return null;
        var model = (await doc.GetSemanticModelAsync())!;
        return model.GetDeclaredSymbol(decl) is IMethodSymbol m ? (m, model, decl) : null;
    }

    static async System.Threading.Tasks.Task<(List<JObject> nodes, Dictionary<string, JObject> edges)> ExpandAsync(string id)
    {
        var nodes = new List<JObject>();
        var edges = new Dictionary<string, JObject>();
        var solution = Ws.CurrentSolution;
        var at = id.LastIndexOf('#');
        var found = id.StartsWith("meta:") || at < 0 ? null : await MethodAtAsync(solution, new Uri(id.Substring(0, at)).LocalPath, int.Parse(id.Substring(at + 1)));
        if (found == null) return (nodes, edges);
        var (method, model, decl) = found.Value;

        void Add(IMethodSymbol target, int line, string? via)
        {
            var node = Node(target, solution);
            var to = (string)node["id"]!;
            nodes.Add(node);
            if (!edges.TryGetValue(to, out var edge)) edges[to] = edge = new JObject { ["from"] = id, ["to"] = to, ["callSiteLines"] = new JArray() };
            if (via != null) edge[via] = true;
            if (line >= 0) ((JArray)edge["callSiteLines"]!).Add(line);
        }

        // Expanding an interface method shows all its implementations.
        if (method.ContainingType.TypeKind == TypeKind.Interface)
        {
            foreach (var impl in (await SymbolFinder.FindImplementationsAsync(method, solution)).OfType<IMethodSymbol>()) Add(impl, -1, "viaInterface");
            return (nodes, edges);
        }
        foreach (var call in decl.DescendantNodes().Where(n => n is InvocationExpressionSyntax || n is BaseObjectCreationExpressionSyntax))
        {
            if (model.GetSymbolInfo(call).Symbol is not IMethodSymbol target) continue;
            target = (target.ReducedFrom ?? target).OriginalDefinition;
            var line = call.GetLocation().GetLineSpan().StartLinePosition.Line;
            var impls = target.ContainingType.TypeKind == TypeKind.Interface
                ? (await SymbolFinder.FindImplementationsAsync(target, solution)).OfType<IMethodSymbol>().ToList()
                : new List<IMethodSymbol>();
            if (impls.Count == 1) Add(impls[0], line, "viaInterface");
            else Add(target, line, null);
            // MediatR-style Send/Publish(message) → the Handle method of every handler for that message type.
            if (call is InvocationExpressionSyntax { ArgumentList.Arguments.Count: > 0 } inv
                && Regex.IsMatch(target.Name, "^(Send|Publish)(Async)?$")
                && model.GetTypeInfo(inv.ArgumentList.Arguments[0].Expression).Type is { } message)
            {
                var name = message.ToDisplayString();
                foreach (var project in solution.Projects)
                    foreach (var type in (await project.GetCompilationAsync())?.GetSymbolsWithName(_ => true, SymbolFilter.Type).OfType<INamedTypeSymbol>() ?? [])
                        if (type.AllInterfaces.Any(i => i.Name.EndsWith("Handler") && i.TypeArguments.FirstOrDefault()?.ToDisplayString() == name))
                            foreach (var handle in type.GetMembers().OfType<IMethodSymbol>().Where(x => x.Name.StartsWith("Handle")))
                                Add(handle, line, "viaMessage");
            }
        }
        return (nodes, edges);
    }

    static IEnumerable<Env.Breakpoint> FileBreakpoints() =>
        Dte.Debugger.Breakpoints.Cast<Env.Breakpoint>().Where(b => b.LocationType == Env.dbgBreakpointLocationType.dbgBreakpointLocationTypeFile);

    static void SendBreakpoints()
    {
        if (!loaded) return;
        var list = new JArray(FileBreakpoints().Select(b => new JObject { ["uri"] = UriOf(b.File), ["line"] = b.FileLine - 1 }));
        var json = list.ToString(Newtonsoft.Json.Formatting.None);
        if (json == lastBreakpoints) return;
        lastBreakpoints = json;
        Post(new JObject { ["type"] = "breakpoints:update", ["breakpoints"] = list });
    }

    /// <summary>Paused → stacks of every thread that is inside solution code (current thread first).</summary>
    static async Task ShowStackAsync()
    {
        if (!loaded) return;
        var program = Dte.Debugger.CurrentProgram;
        if (Dte.Debugger.CurrentMode != Env.dbgDebugMode.dbgBreakMode || program == null)
        {
            Clear();
            return;
        }
        try
        {
            var solution = Ws.CurrentSolution;
            var current = Dte.Debugger.CurrentThread?.ID;
            var nodes = new JArray();
            var edges = new JArray();
            var stacks = new JArray();
            foreach (var t in program.Threads.Cast<Env.Thread>().OrderBy(t => t.ID == current ? 0 : 1).Take(50))
            {
                var frames = new JArray();
                foreach (var f in t.StackFrames.OfType<StackFrame2>())
                {
                    var path = LocalFile(solution, f.FileName);
                    var line = (int)f.LineNumber - 1;
                    var found = path == null ? null : await MethodAtAsync(solution, path, line);
                    if (found == null) continue;
                    var node = Node(found.Value.method, solution);
                    var id = (string)node["id"]!;
                    var callee = (string?)frames.LastOrDefault()?["id"];
                    if (callee != null && callee != id) edges.Add(new JObject { ["from"] = id, ["to"] = callee, ["callSiteLines"] = new JArray(line) });
                    nodes.Add(node);
                    frames.Add(new JObject { ["id"] = id, ["line"] = line });
                }
                if (frames.Count > 0) stacks.Add(new JObject { ["id"] = t.ID, ["name"] = string.IsNullOrEmpty(t.Name) ? $"Thread {t.ID}" : t.Name, ["frames"] = frames });
            }
            Post(new JObject { ["type"] = "graph:add", ["nodes"] = nodes, ["edges"] = edges });
            Post(new JObject { ["type"] = "debug:stack", ["threads"] = stacks });
        }
        catch
        {
            Clear();
        }
    }

    /// <summary>Paths from containers / other machines → the solution file with the longest matching path ending.</summary>
    static string? LocalFile(Solution solution, string path)
    {
        if (string.IsNullOrEmpty(path)) return null;
        if (solution.GetDocumentIdsWithFilePath(path).Any()) return path;
        var parts = Enumerable.Reverse(path.Split('/', '\\')).ToList();
        return solution.Projects.SelectMany(p => p.Documents).Select(d => d.FilePath).OfType<string>()
            .Select(f => (f, score: Enumerable.Reverse(f.Split('/', '\\')).Zip(parts, (a, b) => a.Equals(b, StringComparison.OrdinalIgnoreCase)).TakeWhile(x => x).Count()))
            .Where(x => x.score > 0)
            .OrderByDescending(x => x.score)
            .Select(x => x.f)
            .FirstOrDefault();
    }

    /// <summary>Rewrites node uris and the ids built from them, like mapUris in src/share.ts.</summary>
    static JObject MapUris(JObject flow, Func<string, string> f)
    {
        var ids = new Dictionary<string, string>();
        foreach (var n in flow["nodes"]!)
        {
            var uri = (string?)n["uri"];
            if (string.IsNullOrEmpty(uri)) continue;
            var mapped = f(uri!);
            n["uri"] = mapped;
            n["id"] = ids[(string)n["id"]!] = $"{mapped}#{(int)n["range"]!["start"]!}";
        }
        string Id(JToken x) => ids.TryGetValue((string)x!, out var v) ? v : (string)x!;
        flow["root"] = Id(flow["root"]!);
        foreach (var e in flow["edges"]!)
        {
            e["from"] = Id(e["from"]!);
            e["to"] = Id(e["to"]!);
        }
        flow["expanded"] = new JArray(flow["expanded"]!.Select(Id));
        flow["pinned"] = new JArray(flow["pinned"]!.Select(Id));
        return flow;
    }

    static void SaveFlow(JObject flow)
    {
        var root = flow["nodes"]!.FirstOrDefault(n => (string?)n["id"] == (string?)flow["root"]);
        var dialog = new SaveFileDialog
        {
            InitialDirectory = Dir,
            FileName = Regex.Replace((string?)root?["name"] ?? "flow", @"\W+", "-") + ".flowlens.json",
            Filter = "FlowLens|*.json",
        };
        if (dialog.ShowDialog() != true) return;
        var dir = new Uri(Dir + Path.DirectorySeparatorChar);
        File.WriteAllText(dialog.FileName, MapUris(flow, u => Uri.UnescapeDataString(dir.MakeRelativeUri(new Uri(u)).ToString())).ToString());
        Status("saved " + dialog.FileName);
    }

    public static JObject? LoadFlow()
    {
        var dialog = new OpenFileDialog { InitialDirectory = Dir, Filter = "FlowLens|*.json" };
        if (dialog.ShowDialog() != true) return null;
        var flow = MapUris(JObject.Parse(File.ReadAllText(dialog.FileName)), p =>
        {
            if (SolutionDir == null || string.IsNullOrEmpty(p) || Path.IsPathRooted(p) || p.Contains("://") || p.Contains("..")) return "";
            var full = Path.GetFullPath(Path.Combine(SolutionDir, p));
            return InSolution(full) ? UriOf(full) : "";
        });
        return new JObject { ["type"] = "graph:load", ["flow"] = flow };
    }

    static string Mermaid(JObject flow)
    {
        var key = flow["nodes"]!.Select((n, i) => ((string)n["id"]!, $"n{i}")).ToDictionary(x => x.Item1, x => x.Item2);
        var lines = new List<string> { "flowchart TD" };
        foreach (var n in flow["nodes"]!)
        {
            var label = ((bool?)n["isInterface"] == true ? "◇ " : "") + (string?)n["name"] + (n["timing"] != null ? $" ({(string?)n["timing"]})" : "");
            lines.Add($"  {key[(string)n["id"]!]}[\"{label.Replace("\"", "#quot;")}\"]");
        }
        foreach (var e in flow["edges"]!)
            if (key.TryGetValue((string)e["from"]!, out var a) && key.TryGetValue((string)e["to"]!, out var b))
                lines.Add($"  {a} {((bool?)e["viaMessage"] == true ? "-. message .->" : (bool?)e["viaInterface"] == true ? "-.->" : "-->")} {b}");
        return string.Join("\n", lines);
    }

    /// <summary>Visual Studio gives extensions no AI model, so the prompt goes to the clipboard for Copilot Chat or any AI chat.</summary>
    static void AskAi(JObject flow, string mode)
    {
        var code = flow["nodes"]!
            .Where(n => !string.IsNullOrEmpty((string?)n["code"]))
            .Select(n => $"### {(string?)n["name"]} ({new Uri((string)n["uri"]!).LocalPath}:{(int)n["range"]!["start"]! + 1})\n```\n{string.Join("\n", ((string)n["code"]!).Split('\n').Take(80))}\n```");
        var question = mode == "explain"
            ? "Explain this flow step by step: what happens from the first method to the last, and why. Point out anything risky or surprising."
            : "";
        if (MessageBox.Show("Copy the diagram and method code to your clipboard?", "FlowLens", MessageBoxButton.YesNo) != MessageBoxResult.Yes) return;
        Clipboard.SetText(string.Join("\n\n", new[]
        {
            "You are helping a developer understand how a request flows through their code.",
            "Call graph (Mermaid). Dotted \"message\" edges are MediatR-style dispatch; dashed edges go through an interface; times are from a recorded run.",
            "```mermaid\n" + Mermaid(flow) + "\n```",
            "Code of each method:",
        }.Concat(code).Append("Question: " + question)));
        Status("prompt (diagram + code) copied — paste it into Copilot Chat" + (mode == "ask" ? " and type your question at the end." : "."));
    }
}
