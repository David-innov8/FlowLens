import * as path from 'node:path';
import * as vscode from 'vscode';
import { relocate } from './graph';
import { log } from './log';
import { aiAllowed } from './mcp';
import { redactText } from './otlp';
import type { MethodNode, SavedFlow } from './types';

const workspaceRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri;

/** Rewrites node uris (and the ids built from them) so saved flows work on other machines. */
function mapUris(flow: SavedFlow, f: (uri: string) => string): SavedFlow {
  const ids = new Map(flow.nodes.map((n) => [n.id, n.uri ? `${f(n.uri)}#${n.range.start}` : n.id]));
  const id = (x: string) => ids.get(x) ?? x;
  return {
    root: id(flow.root),
    nodes: flow.nodes.map((n) => ({ ...n, id: id(n.id), uri: n.uri && f(n.uri) })),
    edges: flow.edges.map((e) => ({ ...e, from: id(e.from), to: id(e.to) })),
    expanded: flow.expanded.map(id),
    pinned: flow.pinned.map(id),
    timeline: flow.timeline?.map((s) => ({ ...s, id: id(s.id) })),
  };
}

export async function saveFlow(flow: SavedFlow) {
  const root = workspaceRoot();
  const name = flow.nodes.find((n) => n.id === flow.root)?.name.replace(/\W+/g, '-') || 'flow';
  const target = await vscode.window.showSaveDialog({
    defaultUri: root && vscode.Uri.joinPath(root, `${name}.flowlens.json`),
    filters: { FlowLens: ['json'] },
  });
  if (!target) return;
  const multi = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  // Shared flows are meant to be committed to Git: scrub recorded runtime text even if hideSecrets was off.
  const clean: SavedFlow = {
    ...flow,
    nodes: flow.nodes.map((n) => ({
      ...n,
      ...(n.error && { error: redactText(n.error) }),
      ...(n.spanOnly && {
        name: redactText(n.name),
        code: redactText(n.code),
        ...(n.warnings && { warnings: n.warnings.map(redactText) }),
      }),
    })),
  };
  const portable = mapUris(clean, (u) => vscode.workspace.asRelativePath(vscode.Uri.parse(u), multi));
  await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(portable, null, 2)));
  vscode.window.showInformationMessage(`FlowLens: saved ${vscode.workspace.asRelativePath(target)}`);
}

export async function loadFlow() {
  const [file] = (await vscode.window.showOpenDialog({ defaultUri: workspaceRoot(), filters: { FlowLens: ['json'] } })) ?? [];
  if (!file) return;
  const raw = await vscode.workspace.fs.readFile(file);
  if (raw.byteLength > 10 * 1024 * 1024) {
    vscode.window.showErrorMessage('FlowLens: saved flow file is too large (max 10 MB).');
    return;
  }
  const saved = JSON.parse(Buffer.from(raw).toString()) as SavedFlow;
  if (!saved || typeof saved.root !== 'string' || !Array.isArray(saved.nodes) || !Array.isArray(saved.edges)) {
    vscode.window.showErrorMessage('FlowLens: invalid .flowlens.json file.');
    return;
  }
  saved.expanded = Array.isArray(saved.expanded) ? saved.expanded : [];
  saved.pinned = Array.isArray(saved.pinned) ? saved.pinned : [];
  const folders = vscode.workspace.workspaceFolders ?? [];
  const base = workspaceRoot() ?? vscode.Uri.joinPath(file, '..');
  const flow = mapUris(saved, (p) => {
    if (!p || path.isAbsolute(p) || /:\/\/|\\|(?:^|\/)\.\.(?:\/|$)/.test(p)) return '';
    const hit = folders.find((f) => p.startsWith(`${f.name}/`));
    const target = hit ? vscode.Uri.joinPath(hit.uri, p.slice(hit.name.length + 1)) : vscode.Uri.joinPath(base, p);
    return vscode.workspace.getWorkspaceFolder(target) ? target.toString() : '';
  });
  // Code may have moved since saving: find each method again by name, then rebuild ids from the new lines.
  const found = new Map((await relocate(flow.nodes)).map((m) => [m.from, m.node]));
  const lost = flow.nodes.filter((n) => n.uri && !n.spanOnly && !n.pipeline && !n.external && !found.has(n.id));
  log.info(`opened ${vscode.workspace.asRelativePath(file)}: ${found.size} boxes found, ${lost.length} not found`);
  if (lost.length)
    vscode.window.showWarningMessage(
      `FlowLens: ${lost.length} box(es) no longer match the code (renamed or deleted?) and show the saved version: ${lost.map((n) => n.name).join(', ')}`,
    );
  return mapUris({ ...flow, nodes: flow.nodes.map((n) => (found.has(n.id) ? { ...found.get(n.id)!, id: n.id } : n)) }, (u) => u);
}

export function mermaid(flow: SavedFlow) {
  const key = new Map(flow.nodes.map((n, i) => [n.id, `n${i}`]));
  const text = (n: MethodNode) => `${n.isInterface ? '◇ ' : ''}${n.name}${n.timing ? ` (${n.timing})` : ''}`.replace(/"/g, '#quot;');
  const arrow = (e: SavedFlow['edges'][number]) =>
    e.viaHttp ? '-. http .->' : e.viaMessage ? '-. message .->' : e.viaInterface ? '-.->' : '-->';
  return [
    'flowchart TD',
    ...flow.nodes.map((n) => `  ${key.get(n.id)}["${text(n)}"]`),
    ...flow.edges.filter((e) => key.has(e.from) && key.has(e.to)).map((e) => `  ${key.get(e.from)} ${arrow(e)} ${key.get(e.to)}`),
  ].join('\n');
}

export async function copyMermaid(flow: SavedFlow) {
  await vscode.env.clipboard.writeText('```mermaid\n' + mermaid(flow) + '\n```\n');
  vscode.window.showInformationMessage('FlowLens: Mermaid diagram copied — paste it into a PR, issue or Markdown doc.');
}

export async function savePng(dataUrl: string) {
  if (!dataUrl.startsWith('data:image/png;base64,')) return;
  const root = workspaceRoot();
  const target = await vscode.window.showSaveDialog({ defaultUri: root && vscode.Uri.joinPath(root, 'flow.png'), filters: { Image: ['png'] } });
  if (target) await vscode.workspace.fs.writeFile(target, Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64'));
}

export async function askAi(flow: SavedFlow, mode: 'explain' | 'ask') {
  if (vscode.workspace.isTrusted === false || !aiAllowed()) {
    vscode.window.showInformationMessage('FlowLens: AI is turned off in this workspace, so no code is sent anywhere.');
    return;
  }
  const question =
    mode === 'explain'
      ? 'Explain this flow step by step: what happens from the first method to the last, and why. Point out anything risky or surprising.'
      : await vscode.window.showInputBox({ prompt: 'Ask a question about the flow on screen' });
  if (!question) return;

  const prompt = [
    'You are helping a developer understand how a request flows through their code.',
    'Call graph (Mermaid). Dotted "message" edges are MediatR-style dispatch; dashed edges go through an interface; times are from a recorded run.',
    '```mermaid\n' + mermaid(flow) + '\n```',
    'Code of each method:',
    ...flow.nodes
      .filter((n) => n.code)
      .map((n) => `### ${n.name} (${vscode.workspace.asRelativePath(vscode.Uri.parse(n.uri))}:${n.range.start + 1})\n\`\`\`\n${n.code.split('\n').slice(0, 80).join('\n')}\n\`\`\``),
    `Question: ${question}`,
  ].join('\n\n');

  const [model] = await vscode.lm.selectChatModels();
  if (!model) {
    const choice = await vscode.window.showInformationMessage(
      'FlowLens: this editor gives extensions no AI model. Copy the diagram and method code to your clipboard?',
      'Copy to clipboard',
    );
    if (choice === 'Copy to clipboard') await vscode.env.clipboard.writeText(prompt);
    return;
  }
  const methods = flow.nodes.filter((n) => n.code).length;
  const send = `Send to ${model.name}`;
  if ((await vscode.window.showWarningMessage(`FlowLens: send the diagram and the code of ${methods} method(s) to ${model.name} (${model.vendor})?`, { modal: true }, send)) !== send) return;
  try {
    const answer = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `FlowLens: asking ${model.name}…`, cancellable: true },
      async (_, token) => {
        const res = await model.sendRequest([vscode.LanguageModelChatMessage.User(prompt)], {}, token);
        let text = '';
        for await (const chunk of res.text) text += chunk;
        return text;
      },
    );
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: `# ${question}\n\n${answer}` });
    vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  } catch (e) {
    log.error(`AI request failed: ${e}`);
    vscode.window.showErrorMessage(`FlowLens: AI request failed: ${e instanceof Error ? e.message : e}`);
  }
}
