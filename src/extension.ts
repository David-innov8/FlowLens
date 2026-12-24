import { existsSync } from 'node:fs';
import * as vscode from 'vscode';
import { findEntryPoints, resolveEntry, type EntryPoint } from './entrypoints';
import { expand, known, localFile, methodAt, methodKinds, relocate, rootAt } from './graph';
import { log } from './log';
import { claudeSetup, localTool, mcpConfig, startMcp, stopMcp } from './mcp';
import { closePort, isRecording, isRequest, startRecording, stopRecording, traces } from './otlp';
import { announce, ask, peers, secret } from './windows';
import { dotnetSetup, goSetup, hookBlocker, inMemoryTest, nodeSetup, traceFlow, traceLabel } from './recording';
import { forgetAll, forgetExpired, isHttp, replay, run, saveToken, targetFor, tokenState, type RunUi } from './request';
import { askAi, copyMermaid, loadFlow, saveFlow, savePng } from './share';
import type { CallEdge, Frame, MethodNode, ThreadStack, ToExtension, ToWebview } from './types';

const MAX_THREADS = 50;

let panel: vscode.WebviewPanel | undefined;
let initial: ToWebview | undefined; // what a freshly loaded webview should show
const bar = new Map<string, ToWebview>(); // Run bar state (target, last result), re-sent to a fresh webview
let shownSession: vscode.DebugSession | undefined;
let ext: vscode.ExtensionContext;
let ui: RunUi;
const post = (msg: ToWebview) => panel?.webview.postMessage(msg);
const toBar = (msg: ToWebview) => {
  if (msg.type === 'run:target') bar.clear();
  bar.set(msg.type, msg);
  post(msg);
};
const config = () => vscode.workspace.getConfiguration('flowlens');
const hidden = () => config().get<string[]>('hideCalls', []);
let hookEnv: Record<string, string> | undefined; // set while .NET apps started in the editor are recorded
let ownPort: number | undefined; // this window's recording port
let outside = false; // this window also has the shared port for apps outside the editor
const sendConfig = () => post({ type: 'config', ai: config().get('ai.enabled', true), hide: hidden(), attach: !!hookEnv });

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
      log.warn(`no method found (${lang} language server missing or cursor outside a method)`);
      vscode.window
        .showWarningMessage(`FlowLens: no method found here. Put the cursor inside a method. If it still fails, the ${name} extension may be missing.`, `Find ${name} extension`)
        .then((choice) => choice && vscode.commands.executeCommand('workbench.extensions.search', name));
      return;
    }
    initial = msg;
    bar.clear();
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
  const requests = () => [...traces.values()].filter(isRequest);
  const updateStatus = () => {
    const n = requests().length;
    status.text = `$(record) FlowLens: ${n} request${n === 1 ? '' : 's'}`;
    status.tooltip = `FlowLens records apps started in this window (port ${ownPort})${outside ? ` and apps outside the editor (port ${config().get('recording.port', 4318)})` : ''} — click to open a request`;
    status.show();
  };
  const copySetup = async () => {
    const pick = await vscode.window.showQuickPick(
      [
        { label: '.NET', setup: dotnetSetup, hint: 'paste it into Program.cs' },
        { label: 'Go', setup: goSetup, hint: 'paste it into your main package' },
        { label: 'Node.js', setup: nodeSetup, hint: 'run the commands in a terminal' },
        { label: '.NET in-memory test', description: 'no server, no real login', setup: inMemoryTest(), hint: 'see the comments at the top' },
      ],
      { placeHolder: 'Which language is your app written in?' },
    );
    if (!pick) return;
    await vscode.env.clipboard.writeText(pick.setup);
    vscode.window.showInformationMessage(`FlowLens: ${pick.label} OpenTelemetry setup copied — ${pick.hint}.`);
  };

  const record = async () => {
    if (!isRecording()) await vscode.commands.executeCommand('flowlens.startRecording');
    return isRecording();
  };
  const onSpans = (spans: number, error?: string) => {
    if (error) log.error(`bad OTLP payload: ${error}`);
    else log.trace(`received ${spans} spans`);
    updateStatus();
  };
  // Other FlowLens windows: spans of their requests, agent tool calls, "give me the port for outside apps".
  const peerApi = async (url: string, body: string) => {
    const [, , key, what] = url.split('/');
    if (key !== secret()) return;
    if (what === 'spans') return Object.fromEntries((JSON.parse(body) as string[]).map((id) => [id, traces.get(id) ?? []]));
    if (what === 'tool') {
      const { name, args } = JSON.parse(body);
      return localTool(name, args);
    }
    if (what === 'release') {
      closePort(config().get('recording.port', 4318));
      outside = false;
      announce(ownPort, outside);
      updateStatus();
      log.info('another window now receives apps outside the editor');
      return {};
    }
  };
  // Each window records on its own port (apps started in its terminals/debugger send there), so windows never steal each other's
  // recordings. The shared port (4318) is for apps outside the editor (Docker, other machines): the first window to open it has it.
  const listen = async (quiet: boolean) => {
    const hide = config().get('recording.hideSecrets', true);
    if (!ownPort) {
      const last = ctx.workspaceState.get<number>('flowlens.ownPort', 0); // same port as last time: running apps keep working
      ownPort = await startRecording(last, '127.0.0.1', hide, onSpans, peerApi).catch(() => startRecording(0, '127.0.0.1', hide, onSpans, peerApi));
      ctx.workspaceState.update('flowlens.ownPort', ownPort);
      log.info(`recording apps started in this window on 127.0.0.1:${ownPort}`);
    }
    const port = config().get('recording.port', 4318);
    const host = config().get('recording.host', '127.0.0.1');
    if (!outside) {
      try {
        await startRecording(port, host, hide, onSpans);
        outside = true;
        log.info(`recording apps outside the editor on ${host}:${port}`);
      } catch (e) {
        const holder = peers().find((p) => p.outside);
        log.info(`apps outside the editor (port ${port}) go to ${holder ? `the "${holder.name}" window` : `another program (${e})`}`);
        if (!quiet && holder)
          vscode.window
            .showInformationMessage(`FlowLens: recording apps started in this window. Apps outside the editor (Docker, other machines, port ${port}) go to the "${holder.name}" window.`, 'Receive them here')
            .then((choice) => choice && vscode.commands.executeCommand('flowlens.receiveOutside'));
        else if (!quiet) vscode.window.showErrorMessage(`FlowLens: can't listen on ${host}:${port} (${e}). Change "flowlens.recording.port" or "flowlens.recording.host".`);
      }
    }
    announce(ownPort, outside);
    updateStatus();
    if (quiet || !outside) return;
    // Auto-forwards the port when running over SSH, WSL or Dev Containers.
    const forwarded = await vscode.env.asExternalUri(vscode.Uri.parse(`http://localhost:${port}`));
    vscode.window
      .showInformationMessage(`FlowLens is recording on ${forwarded.toString().replace(/\/$/, '')} (OTLP over HTTP, protobuf or JSON).`, 'Copy setup for my app')
      .then((choice) => choice && copySetup());
  };
  // .NET loads FlowLens's startup hook (dist/agent) into every app started from the editor's terminals and debugger: no app setup.
  const hookDll = vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'agent', 'FlowLens.StartupHook.dll').fsPath;
  const autoAttach = async () => {
    const env = ctx.environmentVariableCollection;
    env.clear();
    hookEnv = undefined;
    if (!config().get('recording.autoAttach', true) || !existsSync(hookDll)) return sendConfig();
    const projects = await vscode.workspace.findFiles('**/*.csproj', '**/{bin,obj,node_modules}/**', 500);
    if (!projects.length) return sendConfig();
    const read = async (u: vscode.Uri) => new TextDecoder().decode(await vscode.workspace.fs.readFile(u));
    const [globalJson] = await vscode.workspace.findFiles('**/global.json', '**/node_modules/**', 1);
    const blocker = hookBlocker(await Promise.all(projects.map(read)), globalJson && (await read(globalJson)));
    if (blocker) {
      log.info(`.NET apps are not recorded automatically: ${blocker} (needs .NET 8+). Use "FlowLens: Copy Recording Setup" instead.`);
      return sendConfig();
    }
    if (!ownPort) await listen(true);
    hookEnv = { DOTNET_STARTUP_HOOKS: hookDll, FLOWLENS_ENDPOINT: `http://127.0.0.1:${ownPort}` };
    for (const [k, v] of Object.entries(hookEnv)) env.replace(k, v);
    env.description = 'FlowLens records .NET apps started in this window';
    log.info('.NET apps started from this window (terminal or debugger) are recorded');
    sendConfig();
  };
  ext = ctx;
  ui = {
    record,
    show: (flow, request) => {
      open({ type: 'graph:load', flow });
      toBar({ type: 'run:target', request });
    },
    result: (result) => toBar({ type: 'run:result', ...result }),
    token: async () => post({ type: 'token:state', ...(await tokenState(ctx)) }),
  };
  // Diagram starts at an HTTP endpoint → fill the Run bar with it (and its last answer).
  const offerRun = async (root: MethodNode | undefined, entry?: EntryPoint) => {
    entry ??= root && (await findEntryPoints(vscode.Uri.parse(root.uri))).find((e) => e.uri.toString() === root.uri && e.pos.line >= root.range.start && e.pos.line <= root.range.end);
    const target = entry && (await targetFor(ctx, entry));
    const shown = initial?.type === 'graph:init' ? initial.node.id : initial?.type === 'graph:load' ? initial.flow.root : undefined;
    if (!target || shown !== root?.id) return;
    toBar({ type: 'run:target', request: target.request });
    if (target.result) toBar({ type: 'run:result', ...target.result });
  };
  const openEntry = async (e: EntryPoint) => {
    known.clear();
    const root = await resolveEntry(e);
    if (root) openRoot(root);
    else if (isHttp(e)) {
      // Inline lambda (e.g. minimal API in Program.cs): no method box, but it can still be run.
      const line = e.pos.line;
      const node: MethodNode = { id: `${e.uri}#${line}`, name: e.label, detail: e.description, uri: e.uri.toString(), range: { start: line, end: line }, code: '', external: false, isInterface: false, spanOnly: true };
      open({ type: 'graph:load', flow: { root: node.id, nodes: [node], edges: [], expanded: [], pinned: [] } });
      return offerRun(node, e);
    } else {
      vscode.window.showTextDocument(e.uri, { selection: new vscode.Range(e.pos, e.pos) });
      vscode.window.showInformationMessage(`FlowLens: ${e.label} is an inline lambda outside any method (e.g. top-level Program.cs), so there is no method box to start from.`);
      return;
    }
    await offerRun(root, e);
  };

  checkForUpdate(ctx).catch((e) => log.warn(`update check failed: ${e}`));
  autoAttach().catch((e) => log.warn(`auto-recording setup failed: ${e}`));
  const prune = () => forgetExpired(ctx).catch((e) => log.warn(`removing old saved requests failed: ${e}`));
  prune();
  const hourly = setInterval(prune, 3_600_000);
  startMcp(ctx).catch((e) => log.warn(`MCP server failed: ${e}`));

  ctx.subscriptions.push(
    log,
    status,
    { dispose: stopRecording },
    { dispose: () => announce(undefined, false) },
    { dispose: () => clearInterval(hourly) },
    { dispose: () => stopMcp(false) }, // other windows still serve agents at the same address
    vscode.commands.registerCommand('flowlens.setupClaude', async () => {
      if (!config().get('ai.enabled', true)) return vscode.window.showInformationMessage('FlowLens: AI is turned off ("flowlens.ai.enabled"), so agents get no access.');
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!cwd) return vscode.window.showInformationMessage('FlowLens: open a folder first.');
      const error = await claudeSetup(cwd);
      if (!error) return vscode.window.showInformationMessage('FlowLens: Claude Code is set up for this project. Start (or restart) `claude` here and ask "why is POST /api/login slow?".');
      vscode.window.showErrorMessage(`FlowLens: couldn't set up Claude Code — ${error}. "FlowLens: Copy MCP Config" gives you the config to paste instead.`);
    }),
    vscode.commands.registerCommand('flowlens.copyMcpConfig', async () => {
      if (!config().get('ai.enabled', true)) return vscode.window.showInformationMessage('FlowLens: AI is turned off ("flowlens.ai.enabled"), so agents get no access.');
      await vscode.env.clipboard.writeText(mcpConfig());
      vscode.window.showInformationMessage('FlowLens: MCP config copied — paste it into .mcp.json (Claude Code) or your agent\'s MCP settings. It contains a secret key: don\'t commit it.');
    }),
    vscode.commands.registerCommand('flowlens.showLog', () => log.show()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('flowlens.ai.enabled') || e.affectsConfiguration('flowlens.mcp')) startMcp(ctx).catch((err) => log.warn(`MCP server failed: ${err}`));
      if (e.affectsConfiguration('flowlens.recording')) autoAttach().catch((err) => log.warn(`auto-recording setup failed: ${err}`));
      else if (e.affectsConfiguration('flowlens')) sendConfig();
    }),
    vscode.debug.registerDebugConfigurationProvider('*', {
      resolveDebugConfiguration: (_, c) =>
        hookEnv && c.request === 'launch' && /coreclr|dotnet/.test(c.type) ? { ...c, env: { ...hookEnv, ...c.env } } : c,
    }),
    // Saved file → refresh its boxes (code and line numbers) in the open diagram.
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      const stale = [...known.values()].map((k) => k.node).filter((n) => n.uri === doc.uri.toString());
      if (!panel || !stale.length) return;
      const moved = await relocate(stale);
      log.info(`${vscode.workspace.asRelativePath(doc.uri)} saved: refreshed ${moved.length}/${stale.length} boxes`);
      post({ type: 'graph:refresh', moved });
    }),
    vscode.commands.registerCommand('flowlens.showFlow', async (uri?: vscode.Uri, pos?: vscode.Position) => {
      const editor = vscode.window.activeTextEditor;
      known.clear();
      const root = uri && pos ? await rootAt(uri, pos) : editor && (await rootAt(editor.document.uri, editor.selection.active));
      openRoot(root);
      offerRun(root).catch((e) => log.warn(`run bar: ${e}`));
    }),
    vscode.commands.registerCommand('flowlens.copySetup', copySetup),
    // "▶ Flow" above controller actions, handlers, hub methods and Go HTTP handlers.
    vscode.languages.registerCodeLensProvider(['csharp', 'go', 'typescript', 'javascript', 'python', 'java', 'kotlin'], {
      async provideCodeLenses(doc) {
        if (!config().get('codeLens', true)) return [];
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
        () => findEntryPoints(),
      );
      log.info(`found ${entries.length} entry points`);
      if (!entries.length) {
        vscode.window.showInformationMessage('FlowLens: no entry points found in this workspace.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        entries.map((e) => ({ label: e.label, description: e.description, detail: vscode.workspace.asRelativePath(e.uri), e })),
        { placeHolder: 'Pick an entry point', matchOnDescription: true },
      );
      if (pick) await openEntry(pick.e);
    }),
    vscode.commands.registerCommand('flowlens.startRecording', () => listen(false)),
    // Pick an endpoint → its diagram opens with the Run bar filled in; edit and press ▶ Run there.
    vscode.commands.registerCommand('flowlens.sendRequest', async () => {
      const pick = await vscode.window.showQuickPick(
        (await findEntryPoints()).filter(isHttp).map((e) => ({ label: e.label, description: e.description, e })),
        { placeHolder: 'Which endpoint should FlowLens call?', matchOnDescription: true },
      );
      if (pick) await openEntry(pick.e);
    }),
    vscode.commands.registerCommand('flowlens.replayRequest', () => replay(ctx, ui)),
    vscode.commands.registerCommand('flowlens.forgetToken', async () => {
      await saveToken(ctx, '');
      ui.token();
      vscode.window.showInformationMessage('FlowLens: saved token removed.');
    }),
    vscode.commands.registerCommand('flowlens.forgetAll', async () => {
      await forgetAll(ctx);
      bar.clear();
      ui.token();
      vscode.window.showInformationMessage('FlowLens: saved test requests, answers and token removed.');
    }),
    vscode.commands.registerCommand('flowlens.receiveOutside', async () => {
      const holder = peers().find((p) => p.outside);
      if (holder) await ask(holder, 'release');
      await new Promise((r) => setTimeout(r, 300)); // let the port close
      await listen(false);
    }),
    vscode.commands.registerCommand('flowlens.stopRecording', () => {
      stopRecording();
      ownPort = undefined;
      outside = false;
      announce(undefined, false);
      status.hide();
      log.info('recording stopped, recorded requests cleared');
    }),
    vscode.commands.registerCommand('flowlens.showRecording', async () => {
      const list = requests().reverse();
      const hidden = traces.size - list.length;
      const groups = new Map<string, typeof list>();
      for (const spans of list) groups.set(traceLabel(spans).label, [...(groups.get(traceLabel(spans).label) ?? []), spans]);
      const pick = await vscode.window.showQuickPick(
        [
          ...[...groups].filter(([, runs]) => runs.length > 1).map(([label, runs]) => ({ label: `$(graph) ${label}`, description: `average of ${runs.length} runs`, runs })),
          ...list.map((spans) => ({ ...traceLabel(spans), runs: [spans] })),
        ],
        {
          placeHolder:
            (list.length ? 'Pick a recorded request' : 'No requests yet — run "FlowLens: Start Recording" and send one') +
            (hidden ? ` (${hidden} health checks / background jobs hidden)` : ''),
        },
      );
      if (!pick) return;
      const flow = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'FlowLens: mapping spans to code' },
        () => traceFlow(pick.runs),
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
  try {
    await route(msg);
  } catch (e) {
    log.error(`${msg.type} failed: ${e instanceof Error ? e.stack : e}`);
    vscode.window.showErrorMessage(`FlowLens: ${msg.type} failed — see Output → FlowLens.`);
  }
}

async function route(msg: ToExtension) {
  switch (msg.type) {
    case 'ready':
      if (initial) post(initial);
      bar.forEach(post);
      sendConfig();
      ui.token();
      sendBreakpoints();
      showStack(vscode.debug.activeStackItem);
      break;
    case 'node:expand': {
      const t = Date.now();
      const added = await expand(msg.id);
      log.info(`expand ${known.get(msg.id)?.node.name ?? msg.id}: ${added.nodes.length} calls in ${Date.now() - t} ms`);
      post({ type: 'graph:add', ...added });
      break;
    }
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
    case 'request:run':
      return run(ext, msg.request, ui);
    case 'request:pick':
      return vscode.commands.executeCommand('flowlens.sendRequest');
    case 'token:set':
      await saveToken(ext, msg.token);
      return ui.token();
    case 'token:reveal':
      return post({ type: 'token:state', ...(await tokenState(ext, true)) });
    case 'copy':
      await vscode.env.clipboard.writeText(msg.text);
      return vscode.window.showInformationMessage('FlowLens: copied.');
    case 'setup:copy':
      return vscode.commands.executeCommand('flowlens.copySetup');
    case 'terminal:new':
      return vscode.commands.executeCommand('workbench.action.terminal.new');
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
  } catch (e) {
    log.warn(`couldn't read the debugger's call stack: ${e}`);
    post({ type: 'debug:clear' });
  }
}

/** Installs from GitHub Releases don't update themselves — offer newer releases. */
async function checkForUpdate(ctx: vscode.ExtensionContext) {
  if (!config().get('checkForUpdates', true)) return;
  const res = await fetch('https://api.github.com/repos/David-innov8/FlowLens/releases/latest');
  if (!res.ok) return;
  const rel = (await res.json()) as { tag_name: string; assets: { name: string; browser_download_url: string }[] };
  const latest = rel.tag_name.replace(/^v/, '');
  const current: string = ctx.extension.packageJSON.version;
  const vsix = rel.assets.find((a) => a.name.endsWith('.vsix'));
  if (!vsix || latest.localeCompare(current, undefined, { numeric: true }) <= 0) return;
  if ((await vscode.window.showInformationMessage(`FlowLens ${latest} is available (you have ${current}).`, 'Update')) !== 'Update') return;
  const file = vscode.Uri.joinPath(ctx.globalStorageUri, vsix.name);
  await vscode.workspace.fs.createDirectory(ctx.globalStorageUri);
  await vscode.workspace.fs.writeFile(file, new Uint8Array(await (await fetch(vsix.browser_download_url)).arrayBuffer()));
  await vscode.commands.executeCommand('workbench.extensions.installExtension', file);
  log.info(`updated to ${latest}`);
  if (await vscode.window.showInformationMessage(`FlowLens updated to ${latest}.`, 'Reload')) vscode.commands.executeCommand('workbench.action.reloadWindow');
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
