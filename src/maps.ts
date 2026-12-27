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

/** Paint a recording onto the code tree: timings on matching methods, SQL/HTTP boxes on the methods that ran them. */
export function paintRun(root: string, code: { nodes: MethodNode[]; edges: CallEdge[]; expanded: string[] }, request: SavedFlow): SavedFlow {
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
