import * as vscode from 'vscode';
import { findEntryPoints, resolveEntry } from './entrypoints';
import { expand, known, localFile, methodAt, methodKinds, rootAt } from './graph';
import { startRecording, stopRecording, traces } from './otlp';
import { dotnetSetup, isRequest, traceFlow, traceLabel } from './recording';
import { askAi, copyMermaid, loadFlow, saveFlow, savePng } from './share';
import type { CallEdge, Frame, MethodNode, ThreadStack, ToExtension, ToWebview } from './types';

const MAX_THREADS = 50;

let panel: vscode.WebviewPanel | undefined;
let initial: ToWebview | undefined; // what a freshly loaded webview should show
let shownSession: vscode.DebugSession | undefined;
const post = (msg: ToWebview) => panel?.webview.postMessage(msg);

const sourceBreakpoints = () =>
  vscode.debug.breakpoints.filter((b): b is vscode.SourceBreakpoint => b instanceof vscode.SourceBreakpoint);

const sendBreakpoints = () =>
  post({
    type: 'breakpoints:update',
    breakpoints: sourceBreakpoints().map((b) => ({ uri: b.location.uri.toString(), line: b.location.range.start.line })),
  });

export function activate(ctx: vscode.ExtensionContext) {
  const open = (msg: ToWebview | undefined) => {
    if (!msg) {
      const lang = vscode.window.activeTextEditor?.document.languageId ?? '';
      const name = { csharp: 'C#', go: 'Go', python: 'Python', java: 'Java', kotlin: 'Kotlin', rust: 'Rust' }[lang] ?? lang;
      vscode.window
        .showWarningMessage(`FlowLens: no method found here. Put the cursor inside a method. If it still fails, the ${name} extension may be missing.`, `Find ${name} extension`)
        .then((choice) => choice && vscode.commands.executeCommand('workbench.extensions.search', name));
      return;
    }
    initial = msg;
    if (panel) {
      panel.reveal();
      post(msg);
      return;
    }
    panel = vscode.window.createWebviewPanel('flowlens', 'FlowLens', vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist')],
    });
    panel.webview.html = html(panel.webview, ctx.extensionUri);
    panel.onDidDispose(() => (panel = undefined));
    panel.webview.onDidReceiveMessage(handle);
  };
  const openRoot = (root: MethodNode | undefined) => open(root && { type: 'graph:init', node: root });

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = 'flowlens.showRecording';
  status.tooltip = 'FlowLens is recording OpenTelemetry traces — click to open one';
  const requests = () => [...traces.values()].filter(isRequest);
  const updateStatus = () => {
    const n = requests().length;
    status.text = `$(record) FlowLens: ${n} request${n === 1 ? '' : 's'}`;
    status.show();
  };
  const copySetup = async () => {
    await vscode.env.clipboard.writeText(dotnetSetup);
    vscode.window.showInformationMessage('FlowLens: .NET OpenTelemetry setup copied — paste it into Program.cs.');
  };

  ctx.subscriptions.push(
    status,
    { dispose: stopRecording },
    vscode.commands.registerCommand('flowlens.showFlow', async (uri?: vscode.Uri, pos?: vscode.Position) => {
      const editor = vscode.window.activeTextEditor;
      known.clear();
      if (uri && pos) openRoot(await rootAt(uri, pos));
      else openRoot(editor && (await rootAt(editor.document.uri, editor.selection.active)));
    }),
    vscode.commands.registerCommand('flowlens.copyDotnetSetup', copySetup),
    // "▶ Flow" above controller actions, handlers, hub methods and Go HTTP handlers.
    vscode.languages.registerCodeLensProvider(['csharp', 'go', 'typescript', 'javascript', 'python', 'java', 'kotlin'], {
      async provideCodeLenses(doc) {
        if (!vscode.workspace.getConfiguration('flowlens').get('codeLens', true)) return [];
        const symbols = (await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', doc.uri)) ?? [];
        const lenses: vscode.CodeLens[] = [];
        const walk = (syms: vscode.DocumentSymbol[], owner: string) => {
          for (const s of syms) {
            const entry =
              /(Controller|Handler|Hub|Consumer|Worker|Job|BackgroundService|Subscriber|Processor|Endpoints?)$/.test(owner) ||
              /^(Handle|Consume|ExecuteAsync)\w*$/.test(s.name.replace(/\(.*/, '')) ||
              /http\.ResponseWriter|\*gin\.Context|echo\.Context|\*fiber\.Ctx/.test(doc.lineAt(s.selectionRange.start.line).text);
            if (methodKinds.includes(s.kind) && entry)
              lenses.push(new vscode.CodeLens(s.selectionRange, { title: '▶ Flow', command: 'flowlens.showFlow', arguments: [doc.uri, s.selectionRange.start] }));
            walk(s.children, s.name);
          }
        };
        walk(symbols, '');
        return lenses;
      },
    }),
    vscode.commands.registerCommand('flowlens.showEntryPoints', async () => {
      const entries = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'FlowLens: finding entry points' },
        findEntryPoints,
      );
      if (!entries.length) {
        vscode.window.showInformationMessage('FlowLens: no entry points found in this workspace.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        entries.map((e) => ({ label: e.label, description: e.description, detail: vscode.workspace.asRelativePath(e.uri), e })),
        { placeHolder: 'Pick an entry point', matchOnDescription: true },
      );
      if (!pick) return;
      known.clear();
      const root = await resolveEntry(pick.e);
      if (!root && pick.e.kind === 'inline') {
        vscode.window.showTextDocument(pick.e.uri, { selection: new vscode.Range(pick.e.pos, pick.e.pos) });
        vscode.window.showInformationMessage(`FlowLens: ${pick.e.label} is an inline lambda outside any method (e.g. top-level Program.cs), so there is no method box to start from.`);
        return;
      }
      openRoot(root);
    }),
    vscode.commands.registerCommand('flowlens.startRecording', async () => {
      const cfg = vscode.workspace.getConfiguration('flowlens');
      const port = cfg.get('recording.port', 4318);
      const host = cfg.get('recording.host', '127.0.0.1');
      try {
        await startRecording(port, host, updateStatus);
      } catch (e) {
        vscode.window.showErrorMessage(`FlowLens: can't listen on ${host}:${port} (${e}). Change "flowlens.recording.port" or "flowlens.recording.host".`);
        return;
      }
      // Auto-forwards the port when running over SSH, WSL or Dev Containers.
      const forwarded = await vscode.env.asExternalUri(vscode.Uri.parse(`http://localhost:${port}`));
      updateStatus();
      const choice = await vscode.window.showInformationMessage(
        `FlowLens is recording on ${forwarded.toString().replace(/\/$/, '')} (OTLP over HTTP, protobuf or JSON).`,
        'Copy .NET setup',
      );
      if (choice) copySetup();
    }),
    vscode.commands.registerCommand('flowlens.stopRecording', () => {
      stopRecording();
      status.hide();
    }),
    vscode.commands.registerCommand('flowlens.showRecording', async () => {
      const list = requests().reverse();
      const hidden = traces.size - list.length;
      const pick = await vscode.window.showQuickPick(
        list.map((spans) => ({ ...traceLabel(spans), spans })),
        {
          placeHolder:
            (list.length ? 'Pick a recorded request' : 'No requests yet — run "FlowLens: Start Recording" and send one') +
            (hidden ? ` (${hidden} health checks / background jobs hidden)` : ''),
        },
      );
      if (!pick) return;
      const flow = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'FlowLens: mapping spans to code' },
        () => traceFlow(pick.spans),
      );
      open({ type: 'graph:load', flow });
    }),
    vscode.commands.registerCommand('flowlens.openFlow', async () => {
      const flow = await loadFlow();
      if (flow) {
        known.clear();
        open({ type: 'graph:load', flow });
      }
    }),
    vscode.debug.onDidChangeBreakpoints(sendBreakpoints),
    vscode.debug.onDidChangeActiveStackItem(showStack),
    vscode.debug.onDidTerminateDebugSession((s) => {
      if (s === shownSession) post({ type: 'debug:clear' });
    }),
  );
}

async function handle(msg: ToExtension) {
  switch (msg.type) {
    case 'ready':
      if (initial) post(initial);
      sendBreakpoints();
      showStack(vscode.debug.activeStackItem);
      break;
    case 'node:expand':
      post({ type: 'graph:add', ...(await expand(msg.id)) });
      break;
    case 'node:open': {
      const k = known.get(msg.id);
      const at = msg.id.lastIndexOf('#');
      const line = Number(msg.id.slice(at + 1));
      vscode.window.showTextDocument(k?.item.uri ?? vscode.Uri.parse(msg.id.slice(0, at)), {
        selection: k?.item.selectionRange ?? new vscode.Range(line, 0, line, 0),
        viewColumn: vscode.ViewColumn.One,
      });
      break;
    }
    case 'breakpoint:toggle': {
      const existing = sourceBreakpoints().filter(
        (b) => b.location.uri.toString() === msg.uri && b.location.range.start.line === msg.line,
      );
      if (existing.length) vscode.debug.removeBreakpoints(existing);
      else
        vscode.debug.addBreakpoints([
          new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.parse(msg.uri), new vscode.Position(msg.line, 0))),
        ]);
      break;
    }
    case 'flow:save':
      return saveFlow(msg.flow);
    case 'flow:mermaid':
      return copyMermaid(msg.flow);
    case 'flow:png':
      return savePng(msg.dataUrl);
    case 'flow:ai':
      return askAi(msg.flow, msg.mode);
  }
}

type DapFrame = { source?: { path?: string }; line: number };

/** Paused → stacks of every thread/goroutine that is inside workspace code (focused thread first). */
async function showStack(item: vscode.DebugThread | vscode.DebugStackFrame | undefined) {
  if (!panel) return;
  // Only a focused stack frame means "paused"; a bare thread or nothing means running/ended.
  if (!item || !('frameId' in item)) return post({ type: 'debug:clear' });
  const { session } = item;
  shownSession = session;
  try {
    const { threads } = (await session.customRequest('threads')) as { threads: { id: number; name: string }[] };
    const ordered = [...threads.filter((t) => t.id === item.threadId), ...threads.filter((t) => t.id !== item.threadId)];
    const nodes: MethodNode[] = [];
    const edges: CallEdge[] = [];
    const stacks: ThreadStack[] = [];
    for (const t of ordered.slice(0, MAX_THREADS)) {
      const { stackFrames } = (await Promise.resolve(session.customRequest('stackTrace', { threadId: t.id, levels: 100 })).catch(() => ({
        stackFrames: [],
      }))) as { stackFrames: DapFrame[] };
      const frames: Frame[] = [];
      for (const f of stackFrames) {
        const uri = f.source?.path && f.line ? await localFile(f.source.path) : undefined;
        const line = f.line - 1; // DAP lines are 1-based
        const node = uri && (await methodAt(uri, line));
        if (!node) continue;
        const callee = frames.at(-1);
        if (callee && callee.id !== node.id) edges.push({ from: node.id, to: callee.id, callSiteLines: [line] });
        nodes.push(node);
        frames.push({ id: node.id, line });
      }
      if (frames.length) stacks.push({ id: t.id, name: t.name, frames });
    }
    post({ type: 'graph:add', nodes, edges });
    post({ type: 'debug:stack', threads: stacks });
  } catch {
    post({ type: 'debug:clear' });
  }
}

function html(webview: vscode.Webview, extensionUri: vscode.Uri) {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', file));
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data: blob:; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${asset('webview.css')}">
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
}
