import type { CallEdge, MethodNode, SavedFlow } from './types';

export type MapView = 'code' | 'request';

/** ▶ Run keeps Code map if it is open, retries a failed draw, else shows Request map. */
export const afterRun = (view: MapView, panel: boolean, root: boolean, entry: boolean) =>
  view === 'code' && panel && root ? 'keep' : view === 'code' && panel && entry ? 'retry' : 'request';

/** Code map re-opens the entry so a failed first draw can succeed. */
export const codeMapOpen = (entry: boolean, root: boolean) => (entry ? 'entry' : root ? 'root' : 'none');

/** Real methods get a second try; inline lambdas do not. */
export const retryResolve = (kind: string) => kind !== 'inline';

/** Request map is available after a recording, or while one is on screen. */
export const canOpenRequest = (...ready: (boolean | undefined)[]) => ready.some(Boolean);

/** Code map keeps calls in code order. Request map puts the slowest call first when timings exist. */
export const rankCall = (view: MapView, heat: number | undefined, callSiteLines: number[], hot: boolean) =>
  view === 'request' && hot ? -(heat ?? 0) : Math.min(Infinity, ...callSiteLines);

const routeKey = (label: string) => label.trim().toLowerCase().replace(/^(\w+) \/*/, '$1 /').replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
const isParam = (part: string) => /^(\{.*\}|:\w+)$/.test(part);

/** The endpoint a request belongs to: "POST api/Auth/login" or "GET /orders/42" → "GET /orders/{id}". */
export function findEntry<T extends { label: string }>(list: T[], label = ''): T | undefined {
  if (!label) return;
  const want = routeKey(label);
  const parts = want.split(/[ /]/);
  return (
    list.find((e) => routeKey(e.label) === want) ??
    list.find((e) => {
      const have = routeKey(e.label).split(/[ /]/);
      return have.length === parts.length && have.every((p, i) => p === parts[i] || isParam(p));
    })
  );
}

/** First real method a recorded request ran, for requests with no matching endpoint. */
export function flowRoot(flow: SavedFlow): MethodNode | undefined {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const queue = [flow.root];
  const seen = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const n = byId.get(id);
    if (n?.uri && !n.spanOnly && !n.external && !n.pipeline) return n;
    for (const e of flow.edges) if (e.from === id) queue.push(e.to);
  }
}

/** Paint a recording onto the code tree: timings on matching methods, SQL/HTTP boxes on the methods that ran them. */
export function paintRun(root: string, code: { nodes: MethodNode[]; edges: CallEdge[]; expanded: string[] }, request: SavedFlow): SavedFlow {
  const start = request.nodes.find((n) => n.id === request.root);
  if (start?.spanOnly && start.id !== root) {
    // The request's first span had no method when recorded: treat the code root as that span.
    const id = (x: string) => (x === start.id ? root : x);
    const warnings = [...(start.warnings ?? []), ...(request.nodes.find((n) => n.id === root)?.warnings ?? [])];
    request = {
      ...request,
      root,
      nodes: request.nodes.filter((n) => n.id !== root).map((n) => (n === start ? { ...n, id: root, spanOnly: false, warnings: warnings.length ? warnings : undefined } : n)),
      edges: request.edges.map((e) => ({ ...e, from: id(e.from), to: id(e.to) })).filter((e) => e.from !== e.to),
      expanded: request.expanded.map(id),
      pinned: request.pinned.filter((p) => p !== root),
      timeline: request.timeline?.map((s) => ({ ...s, id: id(s.id) })),
    };
  } else if (start && start.id !== root && !code.edges.some((e) => e.to === start.id)) {
    request = { ...request, edges: [{ from: root, to: start.id, callSiteLines: [] }, ...request.edges] };
  }
  const byId = new Map(code.nodes.map((n) => [n.id, { ...n }]));
  for (const n of request.nodes) {
    const cur = byId.get(n.id);
    if (cur && !n.spanOnly) byId.set(n.id, { ...cur, timing: n.timing, heat: n.heat, warnings: n.warnings, error: n.error, stats: n.stats });
    else byId.set(n.id, n);
  }
  const edges = new Map(code.edges.map((e) => [`${e.from}->${e.to}`, e]));
  const spanOnly = new Set(request.nodes.filter((n) => n.spanOnly).map((n) => n.id));
  for (const e of request.edges) {
    const key = `${e.from}->${e.to}`;
    if (spanOnly.has(e.to) || spanOnly.has(e.from) || !edges.has(key)) edges.set(key, e);
  }
  return {
    root,
    nodes: [...byId.values()],
    edges: [...edges.values()],
    expanded: [...new Set([...code.expanded, ...request.expanded.filter((id) => byId.has(id))])],
    pinned: request.pinned,
    timeline: request.timeline,
  };
}
