# FlowLens — Plan

> Working name. A VS Code extension that shows your app as a clickable flow diagram of methods, lets you set breakpoints from the diagram, and lights up the path while debugging.

## 1. The Idea

Code is read file by file, but requests travel method to method. FlowLens draws that travel:

- **Boxes** = methods (`Login`, `Transfer`, `Audit`).
- **Arrows** = calls between them.
- **Click a box** → see its code, click a line → real breakpoint.
- **While debugging** → the paused method glows and the call path that led there is highlighted.

Goal: a programmer can jump method → method from entry point to the end and *see* how a request runs.

## 2. Who It's For

- Devs joining a new codebase ("how does a transfer actually work?").
- Devs debugging a request across many layers (controller → handler → service → repo).
- Later: AI agents that need a map of the app.

## 3. Languages

- **.NET (C#)** and **Go** from day one.
- Design stays language-agnostic: anything with a VS Code language server + debug adapter should work later.

## 4. Core Design Decision

**No custom parsers.** VS Code already understands both languages through their extensions. FlowLens only *asks* VS Code:

| Need | VS Code API | .NET provider | Go provider |
|---|---|---|---|
| What does this method call? | `vscode.prepareCallHierarchy` + `vscode.provideOutgoingCalls` | C# extension (Roslyn) | gopls |
| Interface → real implementation | `vscode.executeImplementationProvider` | C# extension (Roslyn) | gopls |
| Method code / range | `vscode.executeDocumentSymbolProvider` | C# extension (Roslyn) | gopls |
| Set / remove breakpoints | `vscode.debug.addBreakpoints` / `removeBreakpoints` | ✅ | ✅ |
| Where is the debugger paused? | `vscode.debug.activeStackItem` + DAP `stackTrace` request | C# debugger | Delve |

Requirement for users: C# extension `ms-dotnettools.csharp` **v2.140+** (call hierarchy added in [roslyn#82865](https://github.com/dotnet/roslyn/pull/82865); Dev Kit not needed) and/or the Go extension installed.

## 5. Architecture

```
┌──────────────────────────┐   postMessage   ┌──────────────────────────┐
│ Extension host (TS)      │ ◄─────────────► │ Webview (React)          │
│ - call hierarchy queries │                 │ - React Flow graph       │
│ - breakpoint sync        │                 │ - node = method + code   │
│ - debug session watcher  │                 │ - click line = breakpoint│
└──────────────────────────┘                 └──────────────────────────┘
```

### Data model

```ts
type MethodNode = {
  id: string;            // uri#startLine
  name: string;          // e.g. "TransferService.Transfer"
  uri: string;
  range: { start: number; end: number };
  language: "csharp" | "go";
  code: string;          // method body snippet
  expanded: boolean;
};

type CallEdge = {
  from: string;          // MethodNode.id
  to: string;
  callSiteLines: number[]; // where in `from` the call happens
  viaInterface?: boolean;
};
```

### Messages

| Direction | Message | Purpose |
|---|---|---|
| ext → web | `graph:init` | Root node |
| web → ext | `node:expand` | Load outgoing calls of a node |
| ext → web | `graph:add` | New nodes + edges |
| web → ext | `node:open` | Open method in editor |
| web → ext | `breakpoint:toggle` | Toggle breakpoint at uri+line |
| ext → web | `breakpoints:update` | Sync breakpoints (editor ↔ diagram) |
| ext → web | `debug:stack` | Current stack frames → highlight path |
| ext → web | `debug:clear` | Session ended / continued |

### Tech stack

- TypeScript, esbuild
- React + `@xyflow/react` (React Flow)
- `elkjs` or `dagre` for auto layout (top → down)

## 6. MVP Scope

### In scope

1. **Command "FlowLens: Show Flow From Here"** — right-click a method (C# or Go) → opens the diagram with that method as the root.
2. **Lazy expand** — click a node's expand button to load its outgoing calls. Nothing loads until clicked.
3. **Workspace-only calls** — hide framework/stdlib calls (only show methods whose files are in the workspace). Toggle to show them.
4. **Interface resolution** — call to an interface method: 1 implementation → link directly; many → show a small picker on the edge.
5. **Code in nodes** — each node shows its method body with line numbers.
6. **Breakpoints from diagram** — click a line number in a node → real VS Code breakpoint. Synced both ways with the editor.
7. **Open in editor** — double-click a node → jump to the method in the editor.
8. **Live debug highlight** — when the debugger pauses: paused node glows, stack path edges highlighted, missing stack frames auto-added to the graph. Only the thread/goroutine that paused.
9. **Sample Go app** — tiny bank API (`login`, `transfer`, `audit`) in `samples/go-bank` for testing.

### Out of scope (post-MVP)

- ~~Auto-detecting entry points~~ — done after MVP (see `MVP_IMPLEMENTATION.md` §Post-MVP).
- ~~MediatR / message bus linking~~ — done after MVP.
- ~~Recording real request runs~~ — done (OpenTelemetry receiver).
- ~~Multi-goroutine / multi-thread views~~ — done.
- ~~Saving, exporting or sharing diagrams~~ — done (`.flowlens.json`, Mermaid, PNG).
- ~~AI features~~ — done (Explain / Ask, VS Code language model API or copy-prompt fallback).
- ~~Other languages~~ — done (TS/JS, Python, Java/Kotlin, Rust). ~~Other editors~~ — Open VSX package, Visual Studio plugin and JetBrains plugin written (`editors/`); VS and JetBrains not yet run in a real IDE.
- ~~Remote debugging, attach-to-process~~ — done (remote path matching + sample attach configs).

### MVP done when

- On **MemoChain** starting from `Memo.Submit`: expand 3+ levels, set a breakpoint from the diagram, run tests in debug, breakpoint hits, path glows.
- On **samples/go-bank** starting from the transfer handler: same flow with Delve.
- Breakpoints set in the editor show up in the diagram and vice versa.
- Diagram stays smooth with 50+ nodes on screen.

## 7. Milestones

| # | Milestone | Output |
|---|---|---|
| 1 | Skeleton | Extension + webview panel renders a hardcoded React Flow graph |
| 2 | Call graph | "Show Flow From Here" + lazy expand via call hierarchy (C# + Go) |
| 3 | Filtering + interfaces | Workspace-only filter, interface → implementation linking |
| 4 | Code + breakpoints | Code in nodes, click-to-breakpoint, two-way sync, open in editor |
| 5 | Live debug | Pause → glow node + highlight stack path |
| 6 | Polish + samples | `samples/go-bank`, layout tweaks, test on MemoChain |

## 8. Risks

| Risk | Why it matters | Plan |
|---|---|---|
| Interfaces / DI | Calls point at interfaces, not real code | Implementation provider + picker (MVP) |
| MediatR / buses | No direct link from `Send` to handler | Post-MVP rule: match command type → `IRequestHandler<T>` |
| Language server gaps | Call hierarchy quality varies (lambdas, generics, Go closures) | Test early on both languages in milestone 2 |
| Huge graphs | Unreadable, slow | Lazy expand, collapse, workspace-only filter |
| Goroutines / async | Many stacks at once | MVP: only the paused thread |
| Debugger differences | C# and Delve report frames differently | Use only standard DAP fields (`source.path`, `line`) |

## 9. Open Decisions

- Final name (FlowLens is a placeholder).
- Layout lib: `elkjs` (better layouts, heavier) vs `dagre` (simpler).
- Node code view: plain highlighted `<pre>` vs embedded Monaco (heavier, but real editor feel).
- Publish to VS Code Marketplace / Open VSX, or keep private first.

## 10. Future Ideas

- Entry point explorer: list all endpoints → pick one → see full flow.
- Record a real request and replay it on the diagram step by step.
- Diff view: how a flow changed between two commits.
- Export flow as Mermaid / image for docs and PRs.
- Feed the flow map to AI agents as context.
