import * as vscode from 'vscode';
import { expand, known, methodAt, rootAt } from './graph';
import type { CallEdge, Frame, MethodNode, ToExtension, ToWebview } from './types';

let panel: vscode.WebviewPanel | undefined;
const post = (msg: ToWebview) => panel?.webview.postMessage(msg);

const sourceBreakpoints = () =>
  vscode.debug.breakpoints.filter((b): b is vscode.SourceBreakpoint => b instanceof vscode.SourceBreakpoint);

const sendBreakpoints = () =>
  post({
    type: 'breakpoints:update',
    breakpoints: sourceBreakpoints().map((b) => ({ uri: b.location.uri.toString(), line: b.location.range.start.line })),
  });

export function activate(ctx: vscode.ExtensionContext) {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('flowlens.showFlow', async () => {
      const editor = vscode.window.activeTextEditor;
      const root = editor && (await rootAt(editor.document.uri, editor.selection.active));
      if (!root) {
        vscode.window.showWarningMessage(
          'FlowLens: no method found here. Put the cursor on a method, and make sure the C# (v2.140+) or Go extension is installed.',
        );
        return;
      }
      if (panel) {
        panel.reveal();
        post({ type: 'graph:init', node: root });
        return;
      }
      panel = vscode.window.createWebviewPanel('flowlens', 'FlowLens', vscode.ViewColumn.Beside, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist')],
      });
      panel.webview.html = html(panel.webview, ctx.extensionUri);
      panel.onDidDispose(() => (panel = undefined));
      panel.webview.onDidReceiveMessage((msg: ToExtension) => handle(msg, root));
    }),
    vscode.debug.onDidChangeBreakpoints(sendBreakpoints),
    vscode.debug.onDidChangeActiveStackItem(showStack),
    vscode.debug.onDidTerminateDebugSession(() => post({ type: 'debug:clear' })),
  );
}

async function handle(msg: ToExtension, root: MethodNode) {
  switch (msg.type) {
    case 'ready':
      post({ type: 'graph:init', node: root });
      sendBreakpoints();
      showStack(vscode.debug.activeStackItem);
      break;
    case 'node:expand':
      post({ type: 'graph:add', ...(await expand(msg.id)) });
      break;
    case 'node:open': {
      const k = known.get(msg.id);
      if (k) vscode.window.showTextDocument(k.item.uri, { selection: k.item.selectionRange, viewColumn: vscode.ViewColumn.One });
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
  }
}

async function showStack(item: vscode.DebugThread | vscode.DebugStackFrame | undefined) {
  if (!panel) return;
  // Only a focused stack frame means "paused"; a bare thread or nothing means running/ended.
  if (!item || !('frameId' in item)) return post({ type: 'debug:clear' });
  try {
    const { stackFrames } = await item.session.customRequest('stackTrace', { threadId: item.threadId, levels: 100 });
    const nodes: MethodNode[] = [];
    const edges: CallEdge[] = [];
    const frames: Frame[] = [];
    for (const f of stackFrames as { source?: { path?: string }; line: number }[]) {
      if (!f.source?.path || !f.line) continue;
      const line = f.line - 1; // DAP lines are 1-based
      const node = await methodAt(vscode.Uri.file(f.source.path), line);
      if (!node) continue;
      const callee = frames.at(-1);
      if (callee && callee.id !== node.id) edges.push({ from: node.id, to: callee.id, callSiteLines: [line] });
      nodes.push(node);
      frames.push({ id: node.id, line });
    }
    post({ type: 'graph:add', nodes, edges });
    post({ type: 'debug:stack', frames });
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
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${asset('webview.css')}">
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
}
