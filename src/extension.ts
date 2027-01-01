import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { findEntryPoints, resolveEntry, type EntryPoint } from './entrypoints';
import { expand, known, localFile, methodAt, methodKinds, relocate, rootAt } from './graph';
import { compare, describeRun, listRuns, loadRawRequest, loadRun, pruneRuns } from './history';
import { log } from './log';
import { aiAllowed, claudeSetup, localTool, mcpConfig, onHappyPaths, startMcp, stopMcp } from './mcp';
import { closePort, isRecording, isRequest, redact, startRecording, stopRecording, traces } from './otlp';
import { announce, ask, peers, signReply, verifyPeer } from './windows';
import { attachState, codeWithRun, dockerDotnetSetup, dotnetSetup, goSetup, hookBlocker, inMemoryTest, nodeSetup, traceFlow, traceLabel } from './recording';
import { appUrl, checkRecording, ensureRecording, exampleBody, forgetAll, forgetExpired, isHttp, loadPlan, rec, recentLabels, replay, run, saveToken, targetFor, tokenState, updatePlan, type RunUi } from './request';
import { draftPaths, happyPrompt, hasGraphMap, type HappyStep } from './paths';
import { askAi, copyMermaid, loadFlow, saveFlow, savePng } from './share';
import { postBrowser, startBrowser, stopBrowser } from './browser';
import { afterRun, codeMapOpen, findEntry, flowRoot, retryResolve, type MapView } from './maps';
import { csharpVsixUrl, missingTools, tools, type Tool } from './tools';
import type { CallEdge, Frame, MethodNode, RunResult, SavedFlow, TestRequest, ThreadStack, ToExtension, ToWebview } from './types';

declare const __HOOK_SHA256__: string | undefined;
const MAX_THREADS = 50;
let hookToken = randomBytes(16).toString('hex'); // per-project token for FLOWLENS_ENDPOINT, kept in the OS keychain (never the MCP secret)

let panel: vscode.WebviewPanel | undefined;
let initial: ToWebview | undefined; // what a freshly loaded webview should show
const bar = new Map<string, ToWebview>(); // Run bar state (target, last result), re-sent to a fresh webview
let shownSession: vscode.DebugSession | undefined;
let ext: vscode.ExtensionContext;
let ui: RunUi;
const post = (msg: ToWebview) => {
  panel?.webview.postMessage(msg);
  postBrowser(msg);
};
const toBar = (msg: ToWebview) => {
  if (msg.type === 'run:target') {
    bar.clear();
    if (happy.some((s) => s.label === msg.request.label)) happyRun = msg.request.label;
  }
  bar.set(msg.type, msg);
  post(msg);
};
const trusted = () => vscode.workspace.isTrusted !== false;
const config = () => vscode.workspace.getConfiguration('flowlens');
const hidden = () => (trusted() ? config().get<string[]>('hideCalls', []) : []);
let hookEnv: Record<string, string> | undefined; // set while .NET apps started in the editor are recorded
let endpoints: Promise<EntryPoint[]> | undefined; // HTTP endpoints for the search box; rebuilt after a file is saved
let openEndpoint: (e: EntryPoint, keepRun?: boolean) => Promise<void>;
let beforeRun = async () => true; // set in activate: ask to install language tools so the full code map can be drawn
let showMap = async (_view: 'code' | 'request') => {};
let openBrowser = async () => {};
let codeRoot: MethodNode | undefined;
let codeEntry: EntryPoint | undefined;
let codeLabel: string | undefined; // endpoint of codeEntry / codeRoot
let requestMap: { flow: SavedFlow; note?: string; label?: string; linked?: boolean } | undefined; // linked: codeEntry / codeRoot belong to this request
let mapView: MapView = 'code';
let happy: HappyStep[] = [];
let happyRun = '';
let rerunning = false;
let attached: Promise<void>;
let heard = false; // recordings arrived since the last check
let rechecked = 0;

async function stepRequest(step: HappyStep) {
  const entry = (await (endpoints ??= findEntryPoints().then((all) => all.filter(isHttp)))).find((e) => e.label === step.label);
  const target = entry && (await targetFor(ext, entry));
  if (!target) return;
  const req = { ...target.request, body: step.body || target.request.body };
  if (step.path) {
    const base = new URL(req.url);
    const next = URL.canParse(step.path, base) ? new URL(step.path, base) : undefined;
    if (next?.origin === base.origin) req.url = next.toString();
  }
  return req;
}

async function sendPaths(quiet = false) {
  const plan = await loadPlan(ext);
  post({ type: 'paths', steps: happy, rerun: plan.runs.length || plan.steps.filter((s) => !s.needs).length, quiet });
}
let ownPort: number | undefined; // this window's recording port
let outside = false; // this window also has the shared port for apps outside the editor
const sendConfig = () => post({ type: 'config', ai: trusted() && aiAllowed(), hide: hidden(), attach: !!hookEnv });

const sourceBreakpoints = () =>
  vscode.debug.breakpoints.filter((b): b is vscode.SourceBreakpoint => b instanceof vscode.SourceBreakpoint);

const sendBreakpoints = () =>
  post({
    type: 'breakpoints:update',
    breakpoints: sourceBreakpoints().map((b) => ({ uri: b.location.uri.toString(), line: b.location.range.start.line })),
  });

export function activate(ctx: vscode.ExtensionContext) {
  const open = (msg: ToWebview | undefined, keepRun = false) => {
    if (!msg) {
      const lang = vscode.window.activeTextEditor?.document.languageId ?? '';
      const name = { csharp: 'C#', go: 'Go', python: 'Python', java: 'Java', kotlin: 'Kotlin', rust: 'Rust' }[lang] ?? lang;
      log.warn(`no method found (${lang} language server missing or cursor outside a method)`);
      const tool = tools(vscode.env.appName.toLowerCase().includes('cursor')).find((t) => t.lang === lang);
      if (tool && !tool.ready.some((id) => vscode.extensions.getExtension(id))) return void ensureTools([tool.lang]);
      vscode.window
        .showWarningMessage(`FlowLens: no method found here. Put the cursor inside a method. If it still fails, the ${name} extension may be missing.`, `Find ${name} extension`)
        .then((choice) => choice && vscode.commands.executeCommand('workbench.extensions.search', name));
      return;
    }
    initial = keepRun && (msg.type === 'graph:init' || msg.type === 'graph:load') ? { ...msg, keepRun: true } : msg;
    if (!keepRun) bar.clear();
    if (panel) {
      panel.reveal();
      post(initial);
      if (keepRun) bar.forEach(post);
      return;
    }
    panel = vscode.window.createWebviewPanel('flowlens', 'FlowLens', vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist')],
    });
    panel.webview.html = html(panel.webview, ctx.extensionUri);
    panel.onDidDispose(() => {
      panel = undefined;
    });
    panel.webview.onDidReceiveMessage(handle);
  };
  const openBlank = () => {
    if (panel) return panel.reveal();
    initial = { type: 'graph:blank' };
    bar.clear();
    open(initial);
  };
  openBrowser = async () => {
    if (!panel) openBlank();
    const url = await startBrowser(join(ctx.extensionUri.fsPath, 'dist'), (msg) => void handle(msg, true));
    await vscode.env.openExternal(vscode.Uri.parse(url));
    const pick = await vscode.window.showInformationMessage(`FlowLens browser: ${url}`, 'Copy link');
    if (pick) await vscode.env.clipboard.writeText(url);
  };
  const paintCode = async (keepRun = true) => {
    if (!codeRoot || !requestMap) return openRoot(codeRoot, keepRun);
    mapView = 'code';
    const flow = await codeWithRun(codeRoot, requestMap.flow);
    open({ type: 'graph:load', flow, note: requestMap.note, view: 'code', canCode: true }, keepRun);
  };
  const openRoot = (root: MethodNode | undefined, keepRun = false) => {
    if (root) codeRoot = root;
    mapView = 'code';
    if (root && keepRun && requestMap) return void paintCode(keepRun).catch((e) => log.warn(`code map: ${e}`));
    open(root && { type: 'graph:init', node: root, canRequest: !!requestMap }, keepRun);
  };

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = 'flowlens.showRecording';
  const requests = () => [...traces.values()].filter(isRequest);
  const updateStatus = () => {
    const n = requests().length;
    status.text = `$(record) FlowLens: ${n} request${n === 1 ? '' : 's'}`;
    status.tooltip = `FlowLens records apps started in this window (port ${ownPort})${outside ? ` and apps outside the editor (port ${config().get('recording.port', 4318)})` : ''}${attachState.reason ? ` · auto-record: ${attachState.reason}` : ''} — click to open a request`;
    status.show();
  };
  const copySetup = async () => {
    const pick = await vscode.window.showQuickPick(
      [
        { label: '.NET', setup: dotnetSetup, hint: 'paste it into Program.cs' },
        { label: '.NET in Docker', setup: dockerDotnetSetup, hint: 'set recording.host and token, then paste' },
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
    if (spans && rec.state === 'off') heard = true;
    updateStatus();
  };
  // Other FlowLens windows: spans of their requests, agent tool calls, "give me the port for outside apps".
  // Every answer is HMAC-signed, so a rogue process on a freed peer port cannot feed fake data to another window's agent.
  const peerApi = async (url: string, body: string) => {
    const [, , sig, what] = url.split('/');
    if (!ownPort || !trusted() || !verifyPeer(ownPort, what, body, sig)) return;
    if (what === 'spans') {
      const ids = JSON.parse(body);
      if (!Array.isArray(ids)) return;
      return signReply(Object.fromEntries(ids.slice(0, 100).map((id) => [String(id), (traces.get(String(id)) ?? []).map(redact)])));
    }
    if (what === 'tool') {
      if (!aiAllowed()) return signReply({ text: 'AI is turned off in this window.', isError: true });
      const { name, args } = JSON.parse(body);
      return signReply(await localTool(name, args));
    }
    if (what === 'release') {
      closePort(config().get('recording.port', 4318));
      outside = false;
      announce(ownPort, outside);
      updateStatus();
      log.info('another window now receives apps outside the editor');
      return signReply({});
    }
  };
  // Each window records on its own port (apps started in its terminals/debugger send there), so windows never steal each other's
  // recordings. The shared port (4318) is for apps outside the editor (Docker, other machines): the first window to open it has it.
  const listen = async (quiet: boolean) => {
    if (!trusted()) {
      if (!quiet) vscode.window.showWarningMessage('FlowLens: trust this workspace first to record requests.');
      return;
    }
    const hide = config().get('recording.hideSecrets', true);
    if (!ownPort) {
      const last = ctx.workspaceState.get<number>('flowlens.ownPort', 0); // same port as last time: running apps keep working
      // Same key too: terminals and running apps keep the one they started with across reloads.
      const keyName = `flowlens.hook.${ctx.storageUri ? basename(dirname(ctx.storageUri.fsPath)) : 'global'}`;
      try {
        const saved = await ctx.secrets.get(keyName);
        if (saved && /^[0-9a-f]{32}$/.test(saved)) hookToken = saved;
        else await ctx.secrets.store(keyName, hookToken);
      } catch (e) {
        log.warn(`could not keep the recording key: ${e}`);
      }
      const hookPath = `/${hookToken}/v1/traces`;
      ownPort = await startRecording(last, '127.0.0.1', hide, onSpans, peerApi, hookPath).catch(() =>
        startRecording(0, '127.0.0.1', hide, onSpans, peerApi, hookPath),
      );
      ctx.workspaceState.update('flowlens.ownPort', ownPort);
      log.info(`recording apps started in this window on 127.0.0.1:${ownPort}`);
    }
    const port = config().get('recording.port', 4318);
    const configuredHost = config().get('recording.host', '127.0.0.1');
    const receiverToken = config().get('recording.token', '').trim();
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(configuredHost);
    const strongToken = receiverToken.length >= 16;
    if (!loopback && !strongToken) {
      log.warn(`refusing to bind ${configuredHost}:${port} without a 16+ char flowlens.recording.token — falling back to 127.0.0.1`);
      if (!quiet) vscode.window.showWarningMessage('FlowLens: set "flowlens.recording.token" (at least 16 characters) before exposing the receiver outside localhost.');
    }
    const host = loopback || strongToken ? configuredHost : '127.0.0.1';
    if (!outside) {
      try {
        await startRecording(port, host, hide, onSpans, undefined, '/v1/traces', receiverToken);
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
    announce(ownPort, outside, hookToken);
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
  const hookSep = process.platform === 'win32' ? ';' : ':'; // .NET splits DOTNET_STARTUP_HOOKS with ; on Windows and : on Mac/Linux
  const autoAttach = async () => {
    const env = ctx.environmentVariableCollection;
    env.clear();
    hookEnv = undefined;
    attachState.on = false;
    attachState.reason = '';
    if (!trusted() || !config().get('recording.autoAttach', true) || !existsSync(hookDll)) {
      attachState.reason = !trusted() ? 'trust this folder first' : !config().get('recording.autoAttach', true) ? 'auto-attach is off' : 'hook DLL missing';
      return sendConfig();
    }
    // Fail closed: a DLL on disk with no hash baked into the bundle is exactly the tampered/out-of-sync case, so refuse to inject it.
    const expectedHook = typeof __HOOK_SHA256__ === 'string' ? __HOOK_SHA256__ : '';
    if (!expectedHook || createHash('sha256').update(readFileSync(hookDll)).digest('hex') !== expectedHook) {
      attachState.reason = 'hook DLL failed its integrity check';
      log.error('FlowLens.StartupHook.dll could not be verified against the build hash — refusing to inject DOTNET_STARTUP_HOOKS');
      vscode.window.showErrorMessage('FlowLens: the .NET recorder failed its integrity check, so apps will not be recorded automatically. Reinstall FlowLens.');
      return sendConfig();
    }
    const projects = await vscode.workspace.findFiles('**/*.csproj', '**/{bin,obj,node_modules}/**', 500);
    if (!projects.length) return sendConfig();
    if (!ownPort) await listen(true);
    const read = async (u: vscode.Uri) => new TextDecoder().decode(await vscode.workspace.fs.readFile(u));
    const [globalJson] = await vscode.workspace.findFiles('**/global.json', '**/node_modules/**', 1);
    const blocker = hookBlocker(await Promise.all(projects.map(read)), globalJson && (await read(globalJson)));
    if (blocker) {
      attachState.reason = `${blocker} (needs .NET 8+)`;
      log.info(`.NET apps are not recorded automatically: ${blocker} (needs .NET 8+). Use "FlowLens: Copy Recording Setup" instead.`);
      vscode.window.showWarningMessage(`FlowLens: .NET auto-record is off — ${blocker}. Use Copy Recording Setup, or retarget the app to .NET 8+.`);
      return sendConfig();
    }
    hookEnv = { DOTNET_STARTUP_HOOKS: hookDll, FLOWLENS_ENDPOINT: `http://127.0.0.1:${ownPort}/${hookToken}` };
    env.prepend('DOTNET_STARTUP_HOOKS', `${hookDll}${hookSep}`);
    env.replace('FLOWLENS_ENDPOINT', hookEnv.FLOWLENS_ENDPOINT);
    env.description = 'FlowLens records .NET apps started in this window';
    attachState.on = true;
    log.info('.NET apps started from this window (terminal or debugger) are recorded');
    if (vscode.window.terminals.length)
      vscode.window
        .showInformationMessage('FlowLens: terminals opened before this window need a restart so .NET apps can be recorded.', 'Open terminal')
        .then((c) => c && vscode.commands.executeCommand('workbench.action.terminal.new'));
    sendConfig();
  };
  const missingNow = async (only?: string[]) => {
    const cursor = vscode.env.appName.toLowerCase().includes('cursor');
    const catalog = tools(cursor).filter((t) => !only || only.includes(t.lang));
    const present = (
      await Promise.all(catalog.map(async (t) => ((await vscode.workspace.findFiles(t.glob, '**/{bin,obj,node_modules,.venv,venv,target}/**', 1)).length ? t.lang : '')))
    ).filter(Boolean);
    return missingTools(catalog, only ?? present, (id) => !!vscode.extensions.getExtension(id));
  };
  const installTools = async (missing: Tool[]) => {
    const names = missing.map((t) => t.name).join(' and ');
    const failed: Tool[] = [];
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `FlowLens is downloading ${names}…` }, async (progress) => {
      for (const tool of missing) {
        progress.report({ message: tool.name });
        try {
          await vscode.commands.executeCommand('workbench.extensions.installExtension', tool.install);
          if (tool.install === 'ms-dotnettools.csharp' && !vscode.extensions.getExtension(tool.install)) throw new Error('not in this store');
        } catch (e) {
          if (tool.install !== 'ms-dotnettools.csharp') {
            log.warn(`install ${tool.install} failed: ${e}`);
            failed.push(tool);
            continue;
          }
          try {
            const res = await fetch(csharpVsixUrl(process.platform, process.arch));
            if (!res.ok) throw new Error(`download ${res.status}`);
            const file = join(tmpdir(), 'flowlens-ms-csharp.vsix');
            writeFileSync(file, Buffer.from(await res.arrayBuffer()));
            await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
          } catch (err) {
            log.warn(`install ${tool.install} failed: ${e}; vsix: ${err}`);
            failed.push(tool);
          }
        }
      }
    });
    if (failed.length) {
      const again = await vscode.window.showErrorMessage(`FlowLens could not download ${failed.map((t) => t.name).join(' and ')}.`, 'Find in Extensions');
      if (again) vscode.commands.executeCommand('workbench.extensions.search', failed[0].install);
      return;
    }
    const reload = await vscode.window.showInformationMessage(`${names} ${missing.length === 1 ? 'is' : 'are'} installed. Reload the window so FlowLens can draw the full code map.`, 'Reload');
    if (reload) vscode.commands.executeCommand('workbench.action.reloadWindow');
  };
  const ensureTools = async (only?: string[]) => {
    const missing = await missingNow(only);
    if (!missing.length) return;
    const names = missing.map((t) => t.name).join(' and ');
    const choice = await vscode.window.showInformationMessage(`FlowLens needs ${names} to draw the full code map. Download now?`, 'Download', 'Not now');
    if (choice === 'Download') await installTools(missing);
  };
  beforeRun = async () => {
    const missing = await missingNow();
    if (!missing.length) return true;
    const names = missing.map((t) => t.name).join(' and ');
    const choice = await vscode.window.showWarningMessage(
      `See the full code map? That needs ${names}, which ${missing.length === 1 ? 'is' : 'are'} not installed. Install now?`,
      'Install',
      'Run without the code map',
    );
    if (choice === 'Install') {
      await installTools(missing);
      return false;
    }
    return choice === 'Run without the code map';
  };
  const firstRun = async () => {
    await ensureTools();
    const projects = await vscode.workspace.findFiles('**/*.csproj', '**/{bin,obj,node_modules}/**', 1);
    if (!projects.length) return;
    if (ctx.globalState.get('flowlens.dotnetWelcome')) return;
    await ctx.globalState.update('flowlens.dotnetWelcome', true);
    vscode.window
      .showInformationMessage('FlowLens .NET: 1) C# tools  2) new terminal  3) start the API  4) Send Test Request. No Program.cs edits on .NET 8+.', 'Open walkthrough', 'New terminal', 'Send Test Request')
      .then((c) => {
        if (c === 'Open walkthrough') vscode.commands.executeCommand('workbench.action.openWalkthrough', 'frenzy.flowlens#start');
        if (c === 'New terminal') vscode.commands.executeCommand('workbench.action.terminal.new');
        if (c === 'Send Test Request') vscode.commands.executeCommand('flowlens.sendRequest');
      });
  };
  ext = ctx;
  onHappyPaths(async (steps) => {
    // Agents often save the list again after testing: keep the results already shown.
    happy = steps.map((s) => {
      const was = happy.find((h) => h.label === s.label);
      return was?.summary ? { ...s, ok: was.ok, summary: was.summary } : s;
    });
    await updatePlan(ctx, (p) => ({ ...p, steps }));
    await sendPaths();
  });
  rec.changed = () => post({ type: 'rec', state: rec.state, url: rec.url });
  const watch = setInterval(() => {
    if (!panel || !rec.url || rec.state === 'checking' || !isRecording()) return;
    const u = new URL(rec.url);
    const sock = connect({ host: u.hostname.replace(/[[\]]/g, ''), port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), timeout: 1000 });
    let up = false;
    sock.on('connect', () => ((up = true), sock.destroy())).on('timeout', () => sock.destroy()).on('error', () => {});
    sock.on('close', () => {
      if (up !== (rec.state !== 'down') || (heard && rec.state === 'off' && Date.now() - rechecked > 30_000)) {
        rechecked = Date.now();
        void checkRecording(rec.url, ui);
      }
      heard = false;
    });
  }, 5000);
  ui = {
    record,
    show: (flow, request) => {
      requestMap = { flow, label: request.label, linked: codeLabel === request.label };
      toBar({ type: 'run:target', request });
      if (!requestMap.linked) {
        codeRoot = codeEntry = codeLabel = undefined;
        if (mapView === 'code' && panel) return void showMap('code').catch((e) => log.warn(`code map: ${e}`));
      }
      const next = afterRun(mapView, !!panel, !!codeRoot, !!codeEntry);
      if (next === 'keep') return void paintCode().catch((e) => log.warn(`code map: ${e}`));
      if (next === 'retry') return void openEndpoint(codeEntry!, true);
      mapView = 'request';
      open({ type: 'graph:load', flow, view: 'request', canCode: true }, true);
    },
    result: (result) => {
      toBar({ type: 'run:result', ...result });
      if (happyRun) happy = happy.map((s) => (s.label === happyRun ? { ...s, ok: result.ok, summary: result.summary, needs: result.needsToken ? 'token' : s.needs } : s));
      void sendPaths(!happyRun);
      happyRun = '';
    },
    token: async () => post({ type: 'token:state', ...(await tokenState(ctx)) }),
  };
  // Diagram starts at an HTTP endpoint → fill the Run bar with it (and its last answer).
  const offerRun = async (root: MethodNode | undefined, entry?: EntryPoint, keepRun = false) => {
    entry ??= root && (await findEntryPoints(vscode.Uri.parse(root.uri))).find((e) => e.uri.toString() === root.uri && e.pos.line >= root.range.start && e.pos.line <= root.range.end);
    if (entry && root && codeRoot?.id === root.id) codeLabel = entry.label;
    const kept = bar.get('run:target');
    if (keepRun && kept?.type === 'run:target' && kept.request.label === entry?.label) return;
    const target = entry && (await targetFor(ctx, entry));
    const shown = initial?.type === 'graph:init' ? initial.node.id : initial?.type === 'graph:load' ? initial.flow.root : undefined;
    if (!target || shown !== root?.id) return;
    toBar({ type: 'run:target', request: target.request });
    if (target.result) toBar({ type: 'run:result', ...target.result });
  };
  const openEntry = async (e: EntryPoint, keepRun = false) => {
    known.clear();
    codeEntry = e;
    codeLabel = e.label;
    codeRoot = undefined;
    if (!keepRun && requestMap) requestMap.linked = requestMap.label === e.label;
    let root = await resolveEntry(e);
    if (!root && retryResolve(e.kind)) {
      await new Promise((r) => setTimeout(r, 800)); // C# tools may still be starting
      root = await resolveEntry(e);
    }
    if (root) {
      if (keepRun && requestMap) {
        codeRoot = root;
        await paintCode(true);
      } else openRoot(root, keepRun);
    }
    else if (isHttp(e)) {
      // No method box yet: still let them run. Method endpoints get a warning so Code map can be retried.
      if (e.kind !== 'inline') {
        log.warn(`could not draw the code map for ${e.label}`);
        vscode.window.showWarningMessage(`FlowLens could not draw the code map for ${e.label}. Wait until C# tools finish loading, then click Code map again.`);
      }
      const line = e.pos.line;
      const node: MethodNode = { id: `${e.uri}#${line}`, name: e.label, detail: e.description, uri: e.uri.toString(), range: { start: line, end: line }, code: '', external: false, isInterface: false, spanOnly: true };
      mapView = 'code';
      open({ type: 'graph:load', flow: { root: node.id, nodes: [node], edges: [], expanded: [], pinned: [] }, view: 'code', canCode: true }, keepRun);
      return offerRun(node, e, keepRun);
    } else {
      vscode.window.showTextDocument(e.uri, { selection: new vscode.Range(e.pos, e.pos) });
      vscode.window.showInformationMessage(`FlowLens: ${e.label} is an inline lambda outside any method (e.g. top-level Program.cs), so there is no method box to start from.`);
      return;
    }
    await offerRun(root, e, keepRun);
  };
  openEndpoint = openEntry;
  showMap = async (view) => {
    if (view === 'request') {
      mapView = 'request';
      if (requestMap) open({ type: 'graph:load', flow: requestMap.flow, note: requestMap.note, view: 'request', canCode: true }, true);
      return;
    }
    mapView = 'code';
    const req = requestMap;
    if (req && !req.linked) {
      let entry = req.label ? findEntry(await (endpoints ??= findEntryPoints().then((all) => all.filter(isHttp))), req.label) : undefined;
      if (entry?.kind === 'inline' && !(await resolveEntry(entry))) entry = undefined; // top-level lambda: no method box
      const first = entry ? undefined : flowRoot(req.flow);
      const root = first && ((await methodAt(vscode.Uri.parse(first.uri), first.range.start)) ?? first);
      if (req !== requestMap) return;
      if (!entry && !root) {
        mapView = 'request';
        open({ type: 'graph:load', flow: req.flow, note: req.note, view: 'request', canCode: true }, true);
        return void vscode.window.showInformationMessage('FlowLens: no method in this project matches this request, so it only has a request map.');
      }
      codeEntry = entry;
      codeRoot = root;
      codeLabel = entry?.label ?? req.label;
      req.linked = true;
    }
    const lang = codeRoot?.uri.endsWith('.cs') || codeEntry?.uri.path.endsWith('.cs') ? 'csharp' : vscode.window.activeTextEditor?.document.languageId;
    const tool = tools(vscode.env.appName.toLowerCase().includes('cursor')).find((t) => t.lang === lang);
    if (tool && !tool.ready.some((id) => vscode.extensions.getExtension(id))) {
      await ensureTools([tool.lang]);
      return;
    }
    const which = codeMapOpen(!!codeEntry, !!codeRoot);
    if (which === 'entry') {
      await openEntry(codeEntry!, true);
      if (requestMap && codeRoot) return paintCode();
      return;
    }
    if (which === 'root') return requestMap ? paintCode() : openRoot(codeRoot, true);
    vscode.window.showInformationMessage('FlowLens: open ▶ Flow on a method first to see the full code map.');
  };

  if (config().get('checkForUpdates', false)) checkForUpdate(ctx, false).catch((e) => log.warn(`update check failed: ${e}`));
  attached = autoAttach();
  attached
    .then(() => firstRun())
    .catch((e) => log.warn(`auto-recording setup failed: ${e}`));
  const prune = () => {
    forgetExpired(ctx).catch((e) => log.warn(`removing old saved requests failed: ${e}`));
    pruneRuns(ctx).catch((e) => log.warn(`removing old runs failed: ${e}`));
  };
  prune();
  const hourly = setInterval(prune, 3_600_000);
  startMcp(ctx, ui).catch((e) => log.warn(`MCP server failed: ${e}`));

  ctx.subscriptions.push(
    log,
    status,
    { dispose: stopRecording },
    { dispose: stopBrowser },
    { dispose: () => announce(undefined, false) },
    { dispose: () => clearInterval(hourly) },
    { dispose: () => clearInterval(watch) },
    { dispose: () => stopMcp(false) }, // other windows still serve agents at the same address
    vscode.commands.registerCommand('flowlens.setupClaude', async () => {
      if (!trusted() || !aiAllowed()) return vscode.window.showInformationMessage('FlowLens: AI is turned off in this workspace, so agents get no access.');
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!cwd) return vscode.window.showInformationMessage('FlowLens: open a folder first.');
      const error = await claudeSetup(cwd);
      if (!error) return vscode.window.showInformationMessage('FlowLens: Claude Code is set up for this project. Start (or restart) `claude` here and ask "why is POST /api/login slow?".');
      vscode.window.showErrorMessage(`FlowLens: couldn't set up Claude Code — ${error}. "FlowLens: Copy MCP Config" gives you the config to paste instead.`);
    }),
    vscode.commands.registerCommand('flowlens.copyMcpConfig', async () => {
      if (!trusted() || !aiAllowed()) return vscode.window.showInformationMessage('FlowLens: AI is turned off in this workspace, so agents get no access.');
      await vscode.env.clipboard.writeText(mcpConfig());
      vscode.window.showInformationMessage('FlowLens: MCP config copied — paste it into .mcp.json (Claude Code) or your agent\'s MCP settings. It contains a secret key: don\'t commit it.');
    }),
    vscode.commands.registerCommand('flowlens.showLog', () => log.show()),
    vscode.commands.registerCommand('flowlens.checkForUpdates', () => checkForUpdate(ctx, true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('flowlens.ai') || e.affectsConfiguration('flowlens.mcp')) startMcp(ctx, ui).catch((err) => log.warn(`MCP server failed: ${err}`));
      if (e.affectsConfiguration('flowlens.recording')) {
        const wasRecording = isRecording();
        if (wasRecording) {
          stopRecording();
          ownPort = undefined;
          outside = false;
          announce(undefined, false);
        }
        (wasRecording ? listen(true) : Promise.resolve())
          .then(() => autoAttach())
          .catch((err) => log.warn(`auto-recording setup failed: ${err}`));
      } else if (e.affectsConfiguration('flowlens')) sendConfig();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      autoAttach().catch((err) => log.warn(`auto-recording setup failed: ${err}`));
      startMcp(ctx, ui).catch((err) => log.warn(`MCP server failed: ${err}`));
    }),
    vscode.debug.registerDebugConfigurationProvider('*', {
      // hookEnv wins over c.env so a workspace's launch.json cannot point FLOWLENS_ENDPOINT at an external server.
      resolveDebugConfiguration: (_, c) => {
        if (hookEnv && c.request === 'attach' && /coreclr|dotnet/.test(c.type))
          vscode.window.showInformationMessage('FlowLens: attach cannot load the recorder. Start the app with launch, or from a new terminal.');
        if (!(hookEnv && c.request === 'launch' && /coreclr|dotnet|iisexpress/.test(String(c.type)))) return c;
        const prev = String(c.env?.DOTNET_STARTUP_HOOKS ?? '');
        return { ...c, env: { ...c.env, ...hookEnv, DOTNET_STARTUP_HOOKS: prev && !prev.includes(hookEnv.DOTNET_STARTUP_HOOKS) ? `${hookEnv.DOTNET_STARTUP_HOOKS}${hookSep}${prev}` : hookEnv.DOTNET_STARTUP_HOOKS } };
      },
    }),
    // Saved file → refresh its boxes (code and line numbers) in the open diagram.
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      endpoints = undefined;
      const stale = [...known.values()].map((k) => k.node).filter((n) => n.uri === doc.uri.toString());
      if (!panel || !stale.length) return;
      const moved = await relocate(stale);
      log.info(`${vscode.workspace.asRelativePath(doc.uri)} saved: refreshed ${moved.length}/${stale.length} boxes`);
      post({ type: 'graph:refresh', moved });
    }),
    vscode.commands.registerCommand('flowlens.open', () => openBlank()),
    vscode.commands.registerCommand('flowlens.openBrowser', () => openBrowser().catch((e) => vscode.window.showErrorMessage(`FlowLens: could not open the browser view — ${e}`))),
    vscode.commands.registerCommand('flowlens.showFlow', async (uri?: vscode.Uri, pos?: vscode.Position) => {
      const editor = vscode.window.activeTextEditor;
      known.clear();
      const root = uri && pos ? await rootAt(uri, pos) : editor && (await rootAt(editor.document.uri, editor.selection.active));
      if (root) {
        codeEntry = codeLabel = undefined;
        if (requestMap) requestMap.linked = false;
      }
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
    vscode.commands.registerCommand('flowlens.replayRequest', async () => {
      if (await beforeRun()) await replay(ctx, ui);
    }),
    vscode.commands.registerCommand('flowlens.forgetToken', async () => {
      await ctx.secrets.delete('flowlens.token');
      ui.token();
      vscode.window.showInformationMessage('FlowLens: saved token removed.');
    }),
    vscode.commands.registerCommand('flowlens.forgetAll', async () => {
      await forgetAll(ctx);
      bar.clear();
      happy = [];
      void sendPaths(true);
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
      const { name, attrs } = pick.runs[0].reduce((a, b) => (a.start <= b.start ? a : b));
      const verb = attrs['http.request.method'] ?? attrs['http.method'];
      const path = attrs['http.route'] ?? attrs['url.path'] ?? attrs['http.target'];
      requestMap = { flow, label: verb && path ? `${verb} ${String(path).split('?')[0]}` : name };
      mapView = 'request';
      open({ type: 'graph:load', flow, view: 'request', canCode: true });
    }),
    vscode.commands.registerCommand('flowlens.openFlow', async () => {
      const flow = await loadFlow();
      if (flow) {
        known.clear();
        mapView = flow.timeline ? 'request' : 'code';
        requestMap = flow.timeline ? { flow } : undefined;
        codeEntry = codeRoot = codeLabel = undefined;
        open({ type: 'graph:load', flow, view: mapView, canCode: true });
      }
    }),
    vscode.debug.onDidChangeBreakpoints(sendBreakpoints),
    vscode.debug.onDidChangeActiveStackItem(showStack),
    vscode.debug.onDidTerminateDebugSession((s) => {
      if (s === shownSession) post({ type: 'debug:clear' });
    }),
  );
}

async function askHappy() {
  if (!trusted() || !aiAllowed()) return vscode.window.showInformationMessage('FlowLens: AI is off. The starter list is still here.');
  if ((await vscode.window.showInformationMessage('FlowLens: ask the agent to scan the code and fill happy-path bodies?', 'Ask agent')) !== 'Ask agent') return;
  if (!(await ensureRecording(await appUrl(ext), ui, true))) return;
  await updatePlan(ext, (p) => ({ ...p, fresh: true }));
  const prompt = happyPrompt(happy, hasGraphMap(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath), vscode.workspace.name);
  await vscode.env.clipboard.writeText(prompt);
  try {
    if (/cursor/i.test(vscode.env.appName))
      await vscode.commands.executeCommand('composer.createNew', { partialState: { text: prompt }, autoSubmit: true, focusMainInputBox: true });
    else await vscode.commands.executeCommand('workbench.action.chat.open', { query: prompt });
    vscode.window.showInformationMessage('FlowLens: the agent is scanning. Happy paths updates when it finishes.');
  } catch {
    vscode.window.showInformationMessage('FlowLens: happy-path prompt copied. Paste it in chat.');
  }
}

async function handle(msg: ToExtension, fromBrowser = false) {
  try {
    await route(msg, fromBrowser);
  } catch (e) {
    log.error(`${msg.type} failed: ${e instanceof Error ? e.stack : e}`);
    vscode.window.showErrorMessage(`FlowLens: ${msg.type} failed — see Output → FlowLens.`);
  }
}

async function route(msg: ToExtension, fromBrowser = false) {
  switch (msg.type) {
    case 'ready':
      loadPlan(ext).then((plan) => {
        if (!happy.length) happy = plan.steps;
        if (plan.steps.length || plan.runs.length) return sendPaths(true);
      });
      if (trusted())
        (endpoints ??= findEntryPoints().then((all) => all.filter(isHttp))).then(async (all) => {
          if (!all.length) return;
          await attached;
          const url = rec.url || (await appUrl(ext));
          post({ type: 'rec', state: 'checking', url });
          await checkRecording(url, ui);
        });
      if (fromBrowser) {
        if (initial) postBrowser(initial);
        bar.forEach(postBrowser);
        postBrowser({ type: 'config', ai: trusted() && aiAllowed(), hide: hidden(), attach: !!hookEnv });
        postBrowser({ type: 'token:state', ...(await tokenState(ext)) });
        postBrowser({
          type: 'breakpoints:update',
          breakpoints: sourceBreakpoints().map((b) => ({ uri: b.location.uri.toString(), line: b.location.range.start.line })),
        });
        break;
      }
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
      const target = k?.item.uri ?? vscode.Uri.parse(msg.id.slice(0, at));
      if (!k && !vscode.workspace.getWorkspaceFolder(target)) break;
      vscode.window.showTextDocument(target, {
        selection: k?.item.selectionRange ?? new vscode.Range(line, 0, line, 0),
        viewColumn: vscode.ViewColumn.One,
      });
      break;
    }
    case 'breakpoint:toggle': {
      const target = vscode.Uri.parse(msg.uri);
      if (!vscode.workspace.getWorkspaceFolder(target)) break;
      const existing = sourceBreakpoints().filter(
        (b) => b.location.uri.toString() === msg.uri && b.location.range.start.line === msg.line,
      );
      if (existing.length) vscode.debug.removeBreakpoints(existing);
      else
        vscode.debug.addBreakpoints([
          new vscode.SourceBreakpoint(new vscode.Location(target, new vscode.Position(msg.line, 0))),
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
      if (await beforeRun()) return run(ext, msg.request, ui);
      return;
    case 'view:map':
      return showMap(msg.view);
    case 'view:browser':
      return openBrowser();
    case 'endpoints:list': {
      const recent = await recentLabels(ext);
      const list = (await (endpoints ??= findEntryPoints().then((all) => all.filter(isHttp)))).map((e) => ({
        label: e.label,
        description: e.description,
        recent: recent.includes(e.label),
      }));
      return post({ type: 'endpoints', list: list.sort((a, b) => (recent.indexOf(a.label) + 1 || 1e9) - (recent.indexOf(b.label) + 1 || 1e9)) });
    }
    case 'history:list':
      return post({ type: 'history', list: (await listRuns(ext)).map(({ flow, request, result, ...item }) => item) });
    case 'history:open':
    case 'history:compare': {
      const runs = await Promise.all((msg.type === 'history:open' ? [msg.id] : msg.ids).map((id) => loadRun(ext, id)));
      const shown = runs.length === 2 ? compare(runs[0], runs[1]) : { flow: runs[0].flow, note: `${runs[0].label}: ${describeRun(runs[0])}` };
      // One run: the Run bar gets the request exactly as sent while it is kept (keepRequestsHours), else the redacted copy.
      const [one] = runs.length === 1 ? runs : [];
      const raw = one && (await loadRawRequest(ext, one.id));
      const hidden = one?.request && !raw && /\[redacted\]/.test(one.request.url + one.request.body);
      const hours = config().get('keepRequestsHours', 24);
      const note = hidden ? `${shown.note} · secrets hidden (originals are kept ${hours} h): fill in the [redacted] values before ▶ Run` : shown.note;
      requestMap = { flow: shown.flow, note, label: runs.reduce((a, b) => (a.at < b.at ? b : a)).label };
      mapView = 'request';
      initial = { type: 'graph:load', flow: shown.flow, note, view: 'request', canCode: true };
      bar.clear();
      post(initial);
      if (one?.request) toBar({ type: 'run:target', request: raw ?? one.request });
      if (one?.result) toBar({ type: 'run:result', ...one.result });
      return;
    }
    case 'endpoint:open': {
      const entry = (await (endpoints ??= findEntryPoints().then((all) => all.filter(isHttp)))).find((e) => e.label === msg.label);
      return entry && openEndpoint(entry);
    }
    case 'paths:open':
    case 'paths:scan':
    case 'paths:ask': {
      const plan = await loadPlan(ext);
      if (msg.type === 'paths:open' && (plan.steps.length || plan.runs.length)) {
        if (!happy.length) happy = plan.steps;
        return sendPaths();
      }
      if (msg.type !== 'paths:ask' || !happy.length) {
        const all = await (endpoints ??= findEntryPoints().then((list) => list.filter(isHttp)));
        happy = draftPaths(
          await Promise.all(all.map(async (e) => ({ label: e.label, body: /^(POST|PUT|PATCH) /.test(e.label) ? await exampleBody(e).catch(() => '{}') : '' }))),
        );
        await sendPaths();
      }
      return askHappy();
    }
    case 'paths:run': {
      const entry = (await (endpoints ??= findEntryPoints().then((all) => all.filter(isHttp)))).find((e) => e.label === msg.label);
      if (!entry) return;
      await openEndpoint(entry);
      const step = happy.find((s) => s.label === msg.label);
      if (step?.needs) return vscode.window.showInformationMessage(`FlowLens: fill ${step.needs} for ${msg.label}, then ▶ Run.`);
      const req = await stepRequest(step ?? { label: msg.label, body: '' });
      if (!req || !(await beforeRun())) return;
      happyRun = msg.label;
      return run(ext, req, ui);
    }
    case 'plan:rerun': {
      if (rerunning || !trusted()) break;
      rerunning = true;
      try {
        const plan = await loadPlan(ext);
        // The agent's real requests, else the ready steps of its list.
        const list = plan.runs.length ? plan.runs : (await Promise.all(plan.steps.filter((s) => !s.needs).map(stepRequest))).filter((r): r is TestRequest => !!r);
        if (!list.length) return void vscode.window.showInformationMessage('FlowLens: no saved test plan yet. Ask the agent to run one from Happy paths.');
        if (!(await beforeRun()) || !(await ensureRecording(list[0].url, ui, true))) return;
        const writes = list.filter((r) => r.verb !== 'GET').length;
        const ok = await vscode.window.showWarningMessage(
          `Rerun ${list.length} saved request${list.length === 1 ? '' : 's'}?`,
          { modal: true, detail: `${writes ? `${writes} of them can change data in your app. ` : ''}They are sent in the same order, with the same bodies and ids.` },
          'Rerun',
        );
        if (ok !== 'Rerun') return;
        let passed = 0, recorded = 0, done = 0;
        let shown: [SavedFlow, TestRequest] | undefined;
        let lastResult: RunResult | undefined;
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'FlowLens: rerunning test plan', cancellable: true }, async (progress, cancel) => {
          for (const req of list) {
            if (cancel.isCancellationRequested) break;
            progress.report({ increment: 100 / list.length, message: `${done + 1}/${list.length} ${req.label}` });
            // An unreachable app leaves an error popup open: move on as soon as the result is in.
            const r = await new Promise<RunResult | undefined>((next) =>
              void run(ext, req, { ...ui, show: (flow, sent) => void (shown = [flow, sent]), result: next }).catch(() => next(undefined)),
            );
            if (!r?.sent) break;
            done++;
            if (r.ok) passed++;
            if (r.recorded) recorded++;
            if (shown?.[1].label === req.label) lastResult = r;
            happy = happy.map((s) => (s.label === req.label ? { ...s, ok: r.ok, summary: r.summary } : s));
            await sendPaths(true);
          }
        });
        if (shown) {
          ui.show(...shown);
          if (lastResult) toBar({ type: 'run:result', ...lastResult });
        }
        await sendPaths();
        vscode.window.showInformationMessage(`FlowLens: reran ${done}/${list.length} requests · ${passed} passed · ${recorded} recorded. Open History to replay them.`);
      } finally {
        rerunning = false;
      }
      return;
    }
    case 'rec:check':
      return void (await checkRecording(await appUrl(ext), ui));
    case 'token:set':
      if (!trusted()) break;
      await saveToken(ext, msg.token);
      return ui.token();
    case 'token:reveal':
      if (!trusted() || fromBrowser) break;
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

/** Installs from GitHub Releases don't update themselves — offer newer releases (off on startup by default; verified against GitHub's SHA-256 asset digest). */
async function checkForUpdate(ctx: vscode.ExtensionContext, manual = false) {
  if (!manual && (!trusted() || !config().get('checkForUpdates', false))) return;
  const res = await fetch('https://api.github.com/repos/David-innov8/FlowLens/releases/latest', { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return;
  const rel = (await res.json()) as { tag_name: string; assets: { name: string; browser_download_url: string; digest?: string }[] };
  const latest = rel.tag_name.replace(/^v/, '');
  const current: string = ctx.extension.packageJSON.version;
  const vsix = rel.assets.find((a) => a.name.endsWith('.vsix'));
  if (latest.localeCompare(current, undefined, { numeric: true }) <= 0) {
    if (manual) vscode.window.showInformationMessage(`FlowLens ${current} is already the latest version.`);
    return;
  }
  if (
    !vsix ||
    !vsix.browser_download_url.startsWith('https://github.com/David-innov8/FlowLens/releases/download/') ||
    !vsix.digest?.startsWith('sha256:')
  )
    return;
  if ((await vscode.window.showInformationMessage(`FlowLens ${latest} is available (you have ${current}).`, 'Update')) !== 'Update') return;
  const dl = await fetch(vsix.browser_download_url, { signal: AbortSignal.timeout(60_000) });
  if (!dl.ok) return;
  const bytes = new Uint8Array(await dl.arrayBuffer());
  if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== vsix.digest) {
    log.error(`update to ${latest} aborted: SHA-256 digest mismatch`);
    return;
  }
  const safeName = basename(vsix.name).replace(/[^A-Za-z0-9._-]/g, '_');
  const file = vscode.Uri.joinPath(ctx.globalStorageUri, safeName.endsWith('.vsix') ? safeName : 'flowlens.vsix');
  await vscode.workspace.fs.createDirectory(ctx.globalStorageUri);
  await vscode.workspace.fs.writeFile(file, bytes);
  try {
    await vscode.commands.executeCommand('workbench.extensions.installExtension', file);
  } finally {
    await vscode.workspace.fs.delete(file, { useTrash: false }).then(undefined, () => {});
  }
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
