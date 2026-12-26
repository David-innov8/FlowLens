import * as vscode from 'vscode';
import { rootAt, unwrap } from './graph';

export type EntryPoint = {
  label: string;
  description: string;
  uri: vscode.Uri;
  pos: vscode.Position;
  /** method: declared at pos · handlerRef: pos is a reference to the handler · inline: lambda, use enclosing method */
  kind: 'method' | 'handlerRef' | 'inline';
};

// Annotation above a method (or above a class, where it sets the route prefix): [verb, route].
const annotations = [
  /\[Http(Get|Post|Put|Delete|Patch|Head)(?:\(\s*"([^"]*)")?/, // ASP.NET
  /\[(Route)\(\s*"([^"]*)"/, // ASP.NET
  /@(Get|Post|Put|Delete|Patch|Request)Mapping(?:\(\s*(?:(?:value|path)\s*=\s*)?"([^"]*)")?/, // Spring
  /@\w+\.(get|post|put|delete|patch|route|api_route)\(\s*['"]([^'"]*)['"]/, // Flask, FastAPI
  /\[(CapSubscribe|Topic|ServiceBusTrigger|QueueTrigger|RabbitMQTrigger)\(\s*"([^"]*)"/, // .NET queues
  /@(RabbitListener|KafkaListener)\([^)]*(?:queues|topics)\s*=\s*"([^"]*)"/, // Spring queues
  /\[(TimerTrigger)\(\s*"([^"]*)"/, // Azure Functions timer
  /@(?:[\w.]*\.)?(Scheduled|task|shared_task)\b(?:\([^)]*\))?/, // Spring @Scheduled, Celery @task
];
// Route or consumer registration call: [verb, route], handler expression follows the match.
const routeCalls = [
  /\.Map(Get|Post|Put|Delete|Patch|Head)\(\s*"([^"]*)"\s*,\s*/, // ASP.NET minimal APIs
  /\.(HandleFunc|Handle|Get|Post|Put|Delete|Patch|GET|POST|PUT|DELETE|PATCH|get|post|put|delete|patch|all)\(\s*['"`]((?:[A-Z]+ )?\/[^'"`]*)['"`]\s*,\s*/, // Go, Express
  /\.(BasicConsume|QueueSubscribe)\(\s*['"`]([^'"`]+)['"`]\s*,\s*/, // RabbitMQ, NATS
];
const classDecl = /\b(?:class|object|struct)\s+(\w+)/;
const mapHub = /\.MapHub<(\w+)>\(\s*"([^"]*)"/;
const hangfire = /RecurringJob\.AddOrUpdate(?:<\w+>)?\(\s*"([^"]+)"\s*,\s*(?:(\w+)\s*=>\s*)?/;
const hubMethod = /^\s*public\s+(?!class\b|static\b|override\b)[\w<>[\],?\s]+?\s(\w+)\s*\(/;
const handlerName = /^[\w.]+(?=\s*[,)])/;
const methodName = /(\w+)\s*(?:<[^>()]*>)?\s*\(/;

const isQueue = /^(CapSubscribe|Topic|ServiceBusTrigger|QueueTrigger|RabbitMQTrigger|RabbitListener|KafkaListener|BasicConsume|QueueSubscribe)$/;
const isJob = /^(TimerTrigger|Scheduled|task|shared_task)$/;
const label = (verb: string, route: string) =>
  isQueue.test(verb) ? `QUEUE ${route}` : isJob.test(verb) ? `JOB ${route}` : `${/^(get|post|put|delete|patch|head)$/i.test(verb) ? verb.toUpperCase() + ' ' : ''}${route}`;
const joinRoute = (...parts: (string | undefined)[]) => {
  const route = parts.filter(Boolean).join('/').replace(/\/+/g, '/');
  return /^([A-Z]+ )?\//.test(route) ? route : '/' + route;
};

export async function findEntryPoints(only?: vscode.Uri): Promise<EntryPoint[]> {
  const files = only ? [only] : await vscode.workspace.findFiles(
    '**/*.{cs,go,ts,tsx,js,mjs,py,java,kt}',
    '{**/bin/**,**/obj/**,**/vendor/**,**/node_modules/**,**/dist/**,**/out/**,**/build/**,**/target/**,**/.venv/**,**/venv/**,**/*_test.go,**/*.test.*,**/*.spec.*,**/*.d.ts,**/*.min.js}',
  );
  const entries: EntryPoint[] = [];
  const hubRoutes = new Map<string, string>();

  for (const uri of files) {
    const lines = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)).split('\n');
    let pendingPrefix = '';
    let prefix = '';
    let cls = '';
    let isHub = false;
    let isWorker = false;
    let consumer = '';
    let group = '';

    lines.forEach((text, i) => {
      const mapped = text.match(/\.MapGroup\(\s*"([^"]*)"/);
      if (mapped) group = mapped[1];
      const c = text.match(classDecl);
      if (c) {
        cls = c[1];
        isHub = /:\s*Hub(?:\b|<)/.test(text);
        isWorker = /:\s*[^{]*\b(?:BackgroundService|IHostedService|IJob)\b/.test(text);
        consumer = text.match(/:\s*[^{]*\bI(?:Consumer|HandleMessages)<\s*(\w+)\s*>/)?.[1] ?? '';
        prefix = pendingPrefix.replace(/\[controller\]/gi, cls.replace(/Controller$/i, ''));
        pendingPrefix = '';
      }

      const hub = text.match(mapHub);
      if (hub) hubRoutes.set(hub[1], hub[2]);
      const hm = isHub && text.match(hubMethod);
      if (hm && hm[1] !== cls) {
        entries.push({ label: 'HUB', description: `${cls}.${hm[1]}`, uri, pos: new vscode.Position(i, text.search(new RegExp(`\\b${hm[1]}\\s*\\(`))), kind: 'method' });
        return;
      }
      const wm = isWorker && text.match(/\b(ExecuteAsync|StartAsync|Execute)\s*\(/);
      if (wm) {
        entries.push({ label: `JOB ${cls}.${wm[1]}`, description: `${cls}.${wm[1]}`, uri, pos: new vscode.Position(i, wm.index!), kind: 'method' });
        return;
      }
      const cm = consumer && text.match(/\b(Consume|Handle)\s*\(/);
      if (cm) {
        entries.push({ label: `QUEUE ${consumer}`, description: `${cls}.${cm[1]}`, uri, pos: new vscode.Position(i, cm.index!), kind: 'method' });
        return;
      }
      const hf = text.match(hangfire);
      if (hf) {
        const after = hf.index! + hf[0].length;
        const call = text.slice(after).match(/^(?!async\b)([\w.]+)\s*\(/);
        entries.push({
          label: `CRON ${hf[1]}`,
          description: call?.[1] ?? '(inline job)',
          uri,
          pos: new vscode.Position(i, after + (call ? call[1].lastIndexOf('.') + 1 : 0)),
          kind: call ? 'handlerRef' : 'inline',
        });
        return;
      }

      for (const re of routeCalls) {
        const m = text.match(re);
        if (!m) continue;
        const start = m.index! + m[0].length;
        const handler = text.slice(start).match(handlerName)?.[0];
        entries.push({
          label: label(m[1], isQueue.test(m[1]) ? m[2] : joinRoute(group, m[2])),
          description: handler ?? '(inline handler)',
          uri,
          pos: new vscode.Position(i, start + (handler ? handler.lastIndexOf('.') + 1 : 0)),
          kind: handler ? 'handlerRef' : 'inline',
        });
        break;
      }

      const annotation = annotations.map((re) => text.match(re)).find(Boolean);
      const isGrpc = text.includes('ServerCallContext') && /\boverride\b/.test(text);
      if (!annotation && !isGrpc) return;
      const j = isGrpc ? i : lines.findIndex((l, k) => k > i && l.trim() !== '' && !/^[@[]/.test(l.trim()));
      if (j < 0) return;
      if (annotation && classDecl.test(lines[j])) {
        pendingPrefix = annotation[2] ?? '';
        return;
      }
      const name = lines[j].match(methodName);
      if (!name || entries.some((e) => e.uri === uri && e.pos.line === j)) return;
      const desc = cls ? `${cls}.${name[1]}` : name[1];
      const raw = annotation?.[2];
      const joined = annotation && (isQueue.test(annotation[1]) ? annotation[2] : isJob.test(annotation[1]) ? annotation[2] || desc : joinRoute(prefix, raw));
      const target = typeof joined === 'string' ? joined.replace(/\[action\]/gi, name[1]) : joined;
      entries.push({
        label: annotation ? label(annotation[1], target!) : `gRPC ${desc}`,
        description: desc,
        uri,
        pos: new vscode.Position(j, name.index!),
        kind: 'method',
      });
    });
  }
  // SignalR: "HUB /hubs/chat SendMessage" once MapHub<ChatHub>("/hubs/chat") is known.
  for (const e of entries) {
    if (e.label !== 'HUB') continue;
    const [hubClass, method] = e.description.split('.');
    e.label = `HUB ${hubRoutes.get(hubClass) ?? hubClass} ${method}`;
  }
  return entries;
}

export async function resolveEntry(e: EntryPoint) {
  let { uri, pos } = e;
  if (e.kind === 'handlerRef') {
    const [def] = (await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', uri, pos)) ?? [];
    if (def) ({ uri, pos } = unwrap(def));
  }
  return rootAt(uri, pos, e.kind === 'inline');
}
