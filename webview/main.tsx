import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Background,
  BaseEdge,
  Controls,
  getBezierPath,
  Handle,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import dagre from '@dagrejs/dagre';
import { toPng } from 'html-to-image';
import '@xyflow/react/dist/style.css';
import './style.css';
import { canOpenRequest, rankCall } from '../src/maps';
import type { CallEdge, HappyStep, HistoryItem, MethodNode, RecState, RunResult, SavedFlow, Step, TestRequest, ThreadStack, TokenState, ToExtension, ToWebview } from '../src/types';

declare const acquireVsCodeApi: undefined | (() => { postMessage(msg: ToExtension): void });
const hostBridge = window as unknown as {
  chrome?: { webview?: { postMessage(m: unknown): void; addEventListener(t: string, f: (e: { data: unknown }) => void): void } };
  flowlensSend?: (m: string) => void;
};
if (hostBridge.chrome?.webview) hostBridge.chrome.webview.addEventListener('message', (e) => window.postMessage(e.data, '*'));
const inBrowser = typeof acquireVsCodeApi !== 'function' && !hostBridge.chrome?.webview && !hostBridge.flowlensSend && /^https?:$/.test(location.protocol);
if (inBrowser) new EventSource('events').onmessage = (e) => window.postMessage(JSON.parse(e.data), '*');
const vscode =
  typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : {
        postMessage: (m: ToExtension) =>
          hostBridge.chrome?.webview
            ? hostBridge.chrome.webview.postMessage(m)
            : hostBridge.flowlensSend
              ? hostBridge.flowlensSend(JSON.stringify(m))
              : void fetch('msg', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(m) }),
      };

const WIDTH = 460;
const LINE = 17;
const HEADER = 34;
const MAX_LINES = 20;
const SCROLLBAR = 16;
const LIMIT = 8; // calls shown per box before "+N more"
const heightOf = (n: MethodNode, code: boolean) =>
  code && n.code ? HEADER + Math.min(n.code.split('\n').length, MAX_LINES) * LINE + 8 + SCROLLBAR : HEADER;
// Okabe–Ito palette: distinguishable with colour blindness. Threads are also numbered, so colour is never the only clue.
const THREAD_COLORS = ['#E69F00', '#56B4E9', '#009E73', '#CC79A7', '#0072B2', '#D55E00', '#F0E442'];
const threadColor = (i: number) => THREAD_COLORS[i % THREAD_COLORS.length];
const canExpand = (n: MethodNode) => !n.external && !n.spanOnly && n.detail !== 'middleware' && n.detail !== 'filter';
const short = (name: string) => name.replace(/[(<].*/, '');
// "Hide noise": logging, mapping, guards and result helpers. Matched against "Method" and "Class.Method".
const NOISE = [
  /^Log(Information|Warning|Error|Debug|Trace|Critical)?$/,
  /^(Map|ProjectTo)$/,
  /^ThrowIf\w*$/,
  /^(Ok|BadRequest|NotFound|NoContent|Created\w*|Unauthorized|Forbid|StatusCode)$/,
  /^(ToString|Equals|GetHashCode|Dispose)$/,
  /^Guard\./,
];
const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

type Dir = 'TB' | 'LR';
type Theme = 'auto' | 'light' | 'dark';
const THEMES: Record<Theme, [label: string, next: Theme]> = {
  auto: ['◐ Auto', 'light'],
  light: ['☀ Light', 'dark'],
  dark: ['☾ Dark', 'auto'],
};
const systemDark = matchMedia('(prefers-color-scheme: dark)');

type BoxData = MethodNode & {
  expanded: boolean;
  bps: Set<string>;
  callSites: Set<number>;
  frameLine?: number;
  topFrame: boolean;
  paused: boolean;
  threads: number[]; // index of each thread that passes through this box
  focused: boolean;
  dim: boolean; // doesn't match the search
  showCode: boolean;
  dir: Dir;
  playing: boolean; // busy at this moment of the playback
  waiting: boolean; // not started yet in the playback
  onToggle: () => void;
  onCode: () => void;
};
type Box = Node<BoxData, 'method'>;
type MoreData = { count: number; groups: string; dir: Dir; onClick: () => void };
type More = Node<MoreData, 'more'>;

function MethodBox({ data: d }: NodeProps<Box>) {
  const cls = [
    'box',
    d.paused && 'paused',
    d.external && 'external',
    d.spanOnly && 'span',
    d.focused && 'focused',
    d.dim && 'dim',
    d.error && 'failed',
    d.playing && 'playing',
    d.waiting && 'waiting',
    !(d.showCode && d.code) && 'compact',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} style={d.threads.length ? { borderColor: threadColor(d.threads[0]) } : undefined}>
      <Handle type="target" position={d.dir === 'TB' ? Position.Top : Position.Left} />
      <div
        className="header"
        // Heat: vermillion (colour-blind safe) tint, stronger = more of the request's own time spent here.
        style={d.heat && d.heat > 0.05 ? { background: `rgba(213, 94, 0, ${(d.heat * 0.55).toFixed(2)})` } : undefined}
        title={`${d.spanOnly ? 'Recorded span (no matching code)' : 'Double-click to open in editor'}${d.heat ? `\nOwn time: ${Math.round(d.heat * 100)}% of the slowest box` : ''}`}
        onDoubleClick={() => !d.spanOnly && vscode.postMessage({ type: 'node:open', id: d.id })}
      >
        <span className="name">
          {d.isInterface && '◇ '}
          {d.name}
          <span className="detail"> {d.detail}</span>
        </span>
        {d.threads.length > 1 &&
          d.threads.map((t) => (
            <span key={t} className="swatch" style={{ background: threadColor(t) }}>
              {t + 1}
            </span>
          ))}
        {d.error && (
          <span className="fail" title={d.error}>
            ✖
          </span>
        )}
        {d.warnings && (
          <span className="warn" title={d.warnings.join('\n')}>
            ⚠ {d.warnings.length}
          </span>
        )}
        {d.timing && <span className="timing">{d.timing}</span>}
        {!d.spanOnly && (
          <button
            className="code-btn"
            title="Open in editor"
            onClick={(e) => {
              e.stopPropagation();
              vscode.postMessage({ type: 'node:open', id: d.id });
            }}
          >
            Open
          </button>
        )}
        {d.code && (
          <button className="code-btn" onClick={d.onCode} title={d.showCode ? 'Hide code' : 'Show code (Enter)'}>
            {'{}'}
          </button>
        )}
        {canExpand(d) && (
          <button onClick={d.onToggle} title={d.expanded ? 'Collapse' : 'Show calls'}>
            {d.expanded ? '−' : '+'}
          </button>
        )}
      </div>
      {d.showCode && d.code && (
        <pre className="code nowheel">
          {d.code.split('\n').map((text, i) => {
            const line = d.range.start + i;
            const lineCls = line === d.frameLine ? (d.topFrame ? 'top' : 'frame') : d.callSites.has(line) ? 'call' : '';
            return (
              <div key={i} className={lineCls}>
                <span
                  className={d.bps.has(`${d.uri}#${line}`) ? 'ln bp' : 'ln'}
                  title={d.spanOnly ? undefined : 'Toggle breakpoint'}
                  onClick={() => !d.spanOnly && vscode.postMessage({ type: 'breakpoint:toggle', uri: d.uri, line })}
                >
                  {line + 1}
                </span>
                {text}
              </div>
            );
          })}
        </pre>
      )}
      <Handle type="source" position={d.dir === 'TB' ? Position.Bottom : Position.Right} />
    </div>
  );
}

function MoreBox({ data: d }: NodeProps<More>) {
  return (
    <div className="box more compact" onClick={d.onClick} title="Show all calls">
      <Handle type="target" position={d.dir === 'TB' ? Position.Top : Position.Left} />
      <div className="header">
        <span className="name">
          +{d.count} more<span className="detail"> {d.groups}</span>
        </span>
      </div>
    </div>
  );
}

// Playback: a dot travels down the arrow when the call starts (dot 0 → 1) and back when it returns.
type DotData = { dot?: number; back?: boolean; failed?: boolean };
function DataEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style, label, data }: EdgeProps<Edge<DotData>>) {
  const [d, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const path = useRef<SVGPathElement>(null);
  const dot = useRef<SVGCircleElement>(null);
  useLayoutEffect(() => {
    if (!path.current || !dot.current || data?.dot === undefined) return;
    const p = path.current.getPointAtLength(data.dot * path.current.getTotalLength());
    dot.current.setAttribute('cx', String(p.x));
    dot.current.setAttribute('cy', String(p.y));
  });
  return (
    <>
      <BaseEdge path={d} markerEnd={markerEnd} style={style} label={label} labelX={labelX} labelY={labelY} />
      {data?.dot !== undefined && (
        <>
          <path ref={path} d={d} fill="none" stroke="none" />
          <circle ref={dot} r={7} className={data.back ? (data.failed ? 'dot failed' : 'dot back') : 'dot'} />
        </>
      )}
    </>
  );
}

// What the endpoint answered, hanging off the first box. Click → full response in the side panel.
const RESPONSE_HEIGHT = HEADER + 3 * LINE + 8;
type ResponseData = RunResult & { dir: Dir; onClick: () => void };
function ResponseBox({ data: d }: NodeProps<Node<ResponseData, 'response'>>) {
  return (
    <div className={`box response ${d.ok ? 'good' : 'failed'}`} onClick={d.onClick} title="Click for the full response">
      <Handle type="target" position={d.dir === 'TB' ? Position.Top : Position.Left} />
      <div className="header">
        <span className="name">
          ← Response<span className="detail"> {d.summary}</span>
        </span>
      </div>
      <pre className="code">{d.body.split('\n').slice(0, 3).join('\n') || '(empty body)'}</pre>
    </div>
  );
}

const nodeTypes = { method: MethodBox, more: MoreBox, response: ResponseBox };
const edgeTypes = { data: DataEdge };
const toggled = (s: Set<string>, id: string) => {
  const next = new Set(s);
  if (!next.delete(id)) next.add(id);
  return next;
};

function Flow() {
  const [root, setRoot] = useState('');
  const [nodes, setNodes] = useState<Record<string, MethodNode>>({});
  const [edges, setEdges] = useState<Record<string, CallEdge>>({});
  const [expanded, setExpanded] = useState(new Set<string>());
  const [pinned, setPinned] = useState(new Set<string>());
  const [threads, setThreads] = useState<ThreadStack[]>([]);
  const [allThreads, setAllThreads] = useState(true);
  const [bps, setBps] = useState(new Set<string>());
  const [showExternal, setShowExternal] = useState(false);
  const [showPipeline, setShowPipeline] = useState(false);
  const [hideNoise, setHideNoise] = useState(true);
  const [hide, setHide] = useState<string[]>([]);
  const [opened, setOpened] = useState(new Set<string>()); // boxes showing their code
  const [allCode, setAllCode] = useState(false);
  const [showAll, setShowAll] = useState(new Set<string>()); // boxes whose "+N more" was clicked
  const [focusMode, setFocusMode] = useState(false);
  const [showTree, setShowTree] = useState(false);
  const [mapView, setMapView] = useState<'code' | 'request'>('code');
  const [canCode, setCanCode] = useState(false);
  const [canRequest, setCanRequest] = useState(false);
  const [dir, setDir] = useState<Dir>(() => (localStorage.getItem('flowlens.dir') as Dir) || 'TB');
  const [exporting, setExporting] = useState(false);
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('flowlens.theme') as Theme) || 'auto');
  const [ai, setAi] = useState(true);
  const [attach, setAttach] = useState(false);
  const [query, setQuery] = useState('');
  const [focus, setFocus] = useState<string>();
  const [target, setTarget] = useState<TestRequest>();
  const [result, setResult] = useState<RunResult>();
  const [running, setRunning] = useState(false);
  const [showBody, setShowBody] = useState(false);
  const [showResponse, setShowResponse] = useState(false); // side panel shows the response instead of box details
  const [token, setToken] = useState<TokenState>({});
  const [showToken, setShowToken] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const awaiting = useRef(false); // a Run from this bar is in flight: open the response when it lands
  const [endpointList, setEndpointList] = useState<{ label: string; description: string; recent: boolean }[]>();
  const [pick, setPick] = useState<string>(); // endpoint search text; undefined = list closed
  const [pickHit, setPickHit] = useState(0);
  const pickInput = useRef<HTMLInputElement>(null);
  const words = (pick ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const picks = pick === undefined ? [] : (endpointList ?? []).filter((e) => words.every((w) => `${e.label} ${e.description}`.toLowerCase().includes(w))).slice(0, 80);
  const [history, setHistory] = useState<HistoryItem[]>();
  const [showHistory, setShowHistory] = useState(false);
  const [happy, setHappy] = useState<HappyStep[]>();
  const [showPaths, setShowPaths] = useState(false);
  const [rerun, setRerun] = useState(0);
  const [rec, setRec] = useState<{ state: RecState; url: string }>();
  const [showRec, setShowRec] = useState(false);
  const [ticked, setTicked] = useState<string[]>([]); // two runs to compare
  const [note, setNote] = useState<string>(); // what the diagram shows, e.g. a before/after summary
  const choose = (label: string) => {
    vscode.postMessage({ type: 'endpoint:open', label });
    pickInput.current?.blur();
  };
  const [timeline, setTimeline] = useState<Step[]>([]);
  const [t, setT] = useState(0); // playback clock, ms into the request
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [, rerender] = useState(0);
  const loaded = useRef(new Set<string>());
  const hit = useRef(0);
  const pendingCenter = useRef<string | undefined>(undefined); // box to centre once it is laid out
  const flow = useReactFlow();

  // Cmd/Ctrl + scroll zooms around the pointer (React Flow zooms on pinch and Ctrl, not Cmd).
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      const pane = (e.target as Element).closest?.('.react-flow__renderer');
      if (!e.metaKey || !pane || (e.target as Element).closest('.nowheel')) return;
      e.preventDefault();
      e.stopPropagation();
      const r = pane.getBoundingClientRect();
      const v = flow.getViewport();
      const zoom = Math.min(2, Math.max(0.1, v.zoom * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.002))));
      const [x, y] = [e.clientX - r.left, e.clientY - r.top];
      flow.setViewport({ x: x - ((x - v.x) * zoom) / v.zoom, y: y - ((y - v.y) * zoom) / v.zoom, zoom });
    };
    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => window.removeEventListener('wheel', onWheel, { capture: true });
  }, [flow]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        pickInput.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Re-render when the computer or the editor switches light/dark.
  useEffect(() => {
    const update = () => rerender((n) => n + 1);
    const observer = new MutationObserver(update);
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    systemDark.addEventListener('change', update);
    return () => {
      observer.disconnect();
      systemDark.removeEventListener('change', update);
    };
  }, []);
  // Auto follows the editor; hosts that don't pass the editor's colours (Visual Studio, JetBrains) follow the computer.
  const editorScheme = document.body.classList.contains('vscode-light') ? 'light' : 'dark';
  const editorColors = !!getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-background');
  const scheme = theme !== 'auto' ? theme : editorColors ? editorScheme : systemDark.matches ? 'dark' : 'light';
  // Keep the editor's own colours when they already match; otherwise use FlowLens' palette.
  const themeClass = editorColors && scheme === editorScheme ? 'flowlens' : `flowlens fl-${scheme}`;

  useEffect(() => {
    const reset = (keepRun = false) => {
      setOpened(new Set());
      setShowAll(new Set());
      setFocus(undefined);
      if (!keepRun) {
        setTarget(undefined);
        setResult(undefined);
      }
      setPlaying(false);
      setT(0);
    };
    const onMessage = ({ data: m }: MessageEvent<ToWebview>) => {
      if (m.type === 'graph:blank') {
        reset();
        setNote(undefined);
        setRoot('');
        setNodes({});
        setEdges({});
        setExpanded(new Set());
        setPinned(new Set());
        setTimeline([]);
        setMapView('code');
        setCanCode(true);
        setCanRequest(false);
        loaded.current = new Set();
      } else if (m.type === 'graph:init') {
        reset(m.keepRun);
        setNote(undefined);
        setMapView('code');
        setCanCode(true);
        setCanRequest(!!m.canRequest);
        setRoot(m.node.id);
        setNodes({ [m.node.id]: m.node });
        setEdges({});
        setExpanded(new Set([m.node.id]));
        setPinned(new Set());
        setTimeline([]);
        loaded.current = new Set([m.node.id]);
        vscode.postMessage({ type: 'node:expand', id: m.node.id });
      } else if (m.type === 'graph:load') {
        reset(m.keepRun);
        setNote(m.note);
        setMapView(m.view ?? (m.flow.timeline ? 'request' : 'code'));
        setCanCode(m.canCode ?? true);
        setCanRequest(canOpenRequest(!!m.flow.timeline, m.view === 'request'));
        setRoot(m.flow.root);
        setNodes(Object.fromEntries(m.flow.nodes.map((n) => [n.id, n])));
        setEdges(Object.fromEntries(m.flow.edges.map((e) => [`${e.from}->${e.to}`, e])));
        setExpanded(new Set(m.flow.expanded));
        setPinned(new Set(m.flow.pinned));
        setTimeline(m.flow.timeline ?? []);
        loaded.current = new Set(m.flow.expanded);
      } else if (m.type === 'graph:add') {
        setNodes((ns) => ({
          ...ns,
          ...Object.fromEntries(
            m.nodes.map((n) => {
              const had = ns[n.id];
              return [n.id, had ? { ...n, timing: n.timing ?? had.timing, heat: n.heat ?? had.heat, warnings: n.warnings ?? had.warnings, error: n.error ?? had.error, stats: n.stats ?? had.stats } : n];
            }),
          ),
        }));
        setEdges((es) => ({ ...Object.fromEntries(m.edges.map((e) => [`${e.from}->${e.to}`, e])), ...es }));
      } else if (m.type === 'breakpoints:update') {
        setBps(new Set(m.breakpoints.map((b) => `${b.uri}#${b.line}`)));
      } else if (m.type === 'debug:stack') {
        setThreads(m.threads);
        setPinned((p) => new Set([...p, ...m.threads.flatMap((t) => t.frames.map((f) => f.id))]));
      } else if (m.type === 'debug:clear') {
        setThreads([]);
      } else if (m.type === 'config') {
        setAi(m.ai);
        setHide(m.hide ?? []);
        setAttach(!!m.attach);
      } else if (m.type === 'run:target') {
        setTarget(m.request);
        setResult(undefined);
      } else if (m.type === 'endpoints') {
        setEndpointList(m.list);
      } else if (m.type === 'history') {
        setHistory(m.list);
      } else if (m.type === 'paths') {
        setHappy(m.steps);
        setRerun(m.rerun ?? 0);
        if (!m.quiet) setShowPaths(true);
      } else if (m.type === 'rec') {
        setRec(m);
      } else if (m.type === 'token:state') {
        setToken(m);
      } else if (m.type === 'run:result') {
        setResult(m);
        setRunning(false);
        if (canOpenRequest(m.recorded)) setCanRequest(true);
        if (m.needsToken) setShowToken(true);
        if (awaiting.current) {
          awaiting.current = false;
          if (m.sent) setShowResponse(true);
          if (m.recorded) setPlaying(true); // play the new recording right away
        }
      } else if (m.type === 'graph:refresh') {
        // Boxes whose method moved get a new id (uri#line): rename them everywhere.
        const to = new Map(m.moved.map((x) => [x.from, x.node.id]));
        const id = (x: string) => to.get(x) ?? x;
        setNodes((ns) => {
          const next = { ...ns };
          for (const { from } of m.moved) delete next[from];
          for (const { from, node } of m.moved) if (ns[from]) next[node.id] = { ...ns[from], id: node.id, range: node.range, code: node.code };
          return next;
        });
        setEdges((es) => Object.fromEntries(Object.values(es).map((e) => [`${id(e.from)}->${id(e.to)}`, { ...e, from: id(e.from), to: id(e.to) }])));
        setRoot(id);
        setExpanded((s) => new Set([...s].map(id)));
        setPinned((s) => new Set([...s].map(id)));
        setOpened((s) => new Set([...s].map(id)));
        setShowAll((s) => new Set([...s].map(id)));
        setTimeline((tl) => tl.map((s) => ({ ...s, id: id(s.id) })));
        setFocus((f) => f && id(f));
        loaded.current = new Set([...loaded.current].map(id));
      }
    };
    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const toggle = (n: MethodNode) => {
    const open = !expanded.has(n.id);
    setExpanded((s) => toggled(s, n.id));
    if (open && (n.isInterface || !loaded.current.has(n.id))) {
      loaded.current.add(n.id);
      vscode.postMessage({ type: 'node:expand', id: n.id });
    }
  };

  const frameIds = new Set(threads.flatMap((th) => th.frames.map((f) => f.id)));
  const codeShown = (id: string) => allCode || opened.has(id) || frameIds.has(id);
  const size = (id: string) => heightOf(nodes[id], codeShown(id));

  // Visible = reachable from root (or a debug frame / middleware head) through expanded nodes.
  const layout = useMemo(() => {
    const safeRegex = (p: string) => p.length <= 120 && !/(\+|\*|\{\d+,?\d*\})\s*\)\s*(\+|\*|\?|\{)/.test(p);
    const noise = [...NOISE, ...hide.filter(safeRegex).flatMap((p) => { try { return [new RegExp(p)]; } catch { return []; } })]; // prettier-ignore
    const noisy = (n: MethodNode) => noise.some((r) => r.test(short(n.name)) || r.test(`${n.detail.split('.').pop()}.${short(n.name)}`));
    const allowed = (id: string) =>
      !!nodes[id] &&
      (showExternal || !nodes[id].external) &&
      (showPipeline || !nodes[id].pipeline) &&
      (!hideNoise || id === root || pinned.has(id) || !noisy(nodes[id]));
    const isShown = (e: CallEdge) =>
      allowed(e.from) &&
      allowed(e.to) &&
      !(showPipeline && e.bypassPipeline) &&
      (expanded.has(e.from) || pinned.has(e.to) || (nodes[e.from]?.pipeline && !e.callSiteLines.length));
    const out = new Map<string, CallEdge[]>();
    for (const e of Object.values(edges)) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
    const kids = (id: string) => (out.get(id) ?? []).filter(isShown);
    const preRoots = showPipeline
      ? Object.values(nodes)
          .filter((n) => n.pipeline && !Object.values(edges).some((e) => e.to === n.id && allowed(e.from)))
          .map((n) => n.id)
      : [];
    const starts = [...new Set([root, ...pinned, ...preRoots])].filter(allowed);

    // Call tree (sidebar): everything reachable, ignoring "+N more" and focus mode.
    const tree: { id: string; depth: number; parent?: string }[] = [];
    const seen = new Set<string>();
    const walk = (id: string, depth: number, parent?: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      tree.push({ id, depth, parent });
      for (const e of kids(id)) walk(e.to, depth + 1, id);
    };
    starts.forEach((id) => walk(id, 0));

    // Diagram: at most LIMIT calls per box (slowest first when recorded, else in code order), the rest behind "+N more".
    const hot = mapView === 'request' && Object.values(nodes).some((n) => n.heat);
    const rank = (e: CallEdge) => rankCall(mapView, nodes[e.to]?.heat, e.callSiteLines, hot);
    const parent: Record<string, string> = {};
    const visible = new Set(starts);
    let more: { id: string; parent: string; hidden: string[] }[] = [];
    const queue = [...starts];
    while (queue.length) {
      const id = queue.shift()!;
      let shown = kids(id).map((e) => e.to);
      if (shown.length > LIMIT && !showAll.has(id)) {
        const sorted = kids(id).sort((a, b) => rank(a) - rank(b)).map((e) => e.to);
        shown = sorted.filter((to, i) => i < LIMIT || pinned.has(to));
        more.push({ id: `more:${id}`, parent: id, hidden: sorted.filter((to) => !shown.includes(to)) });
      }
      for (const to of shown) {
        if (visible.has(to)) continue;
        visible.add(to);
        parent[to] = id;
        queue.push(to);
      }
    }
    const chain: string[] = [];
    for (let id = focus; id && visible.has(id); id = parent[id]) chain.unshift(id);
    // Focus mode: only the path from the start to the selected box, plus its calls.
    if (focusMode && focus && chain.length) {
      const keep = new Set([...chain, ...kids(focus).map((e) => e.to)]);
      for (const id of visible) if (!keep.has(id)) visible.delete(id);
      more = more.filter((m) => m.parent === focus);
    }
    const shownEdges = Object.values(edges).filter((e) => visible.has(e.from) && visible.has(e.to) && isShown(e));

    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: dir, nodesep: dir === 'TB' ? 40 : 20, ranksep: 70 });
    g.setDefaultEdgeLabel(() => ({}));
    visible.forEach((id) => g.setNode(id, { width: WIDTH, height: size(id) }));
    more.forEach((m) => g.setNode(m.id, { width: WIDTH, height: HEADER }));
    shownEdges.forEach((e) => g.setEdge(e.from, e.to));
    more.forEach((m) => g.setEdge(m.parent, m.id));
    const answered = !!result?.sent && visible.has(root);
    if (answered) {
      g.setNode('response', { width: WIDTH, height: RESPONSE_HEIGHT });
      g.setEdge(root, 'response');
    }
    dagre.layout(g);
    const at = (id: string, h: number) => ({ x: g.node(id).x - WIDTH / 2, y: g.node(id).y - h / 2 });
    const pos = Object.fromEntries([...visible].map((id) => [id, at(id, size(id))]));
    const response = answered ? at('response', RESPONSE_HEIGHT) : undefined;
    return { pos, shownEdges, more: more.map((m) => ({ ...m, ...at(m.id, HEADER) })), response, tree, chain };
  }, [root, nodes, edges, expanded, pinned, showExternal, showPipeline, hideNoise, hide, showAll, focusMode, focus, dir, opened, allCode, threads, result]);

  // One path per thread: its frames plus interface nodes sitting between two of its frames.
  const shownThreads = allThreads ? threads : threads.slice(0, 1);
  const paths = shownThreads.map((th) => {
    const ids = new Set(th.frames.map((f) => f.id));
    for (const n of Object.values(nodes)) {
      const between = (side: 'in' | 'out') =>
        layout.shownEdges.some((e) => (side === 'in' ? e.to === n.id && ids.has(e.from) : e.from === n.id && ids.has(e.to)));
      if (n.isInterface && between('in') && between('out')) ids.add(n.id);
    }
    return ids;
  });

  // Playback of the recorded run: 1× plays the whole request in about 5 seconds.
  const total = Math.max(0, ...timeline.map((s) => s.end));
  const playback = total > 0 && (playing || (t > 0 && t < total));
  // Very short steps stay lit for a moment so they can be seen.
  const steps = playback ? timeline.filter((s) => s.start <= t) : [];
  const active = new Set(steps.filter((s) => t < Math.max(s.end, s.start + total * 0.04)).map((s) => s.id));
  const started = new Set(steps.map((s) => s.id));
  const inTimeline = new Set(timeline.map((s) => s.id));
  const newest = steps.filter((s) => active.has(s.id)).at(-1)?.id;
  const hop = total * 0.04; // one trip of a dot along an arrow, in recorded ms
  const dotInto = (to: string): DotData => {
    for (const s of steps) {
      if (s.id !== to) continue;
      const back = Math.max(s.end, s.start + hop);
      if (t < s.start + hop) return { dot: (t - s.start) / hop };
      if (t >= back && t < back + hop) return { dot: 1 - (t - back) / hop, back: true, failed: s.error };
    }
    return {};
  };
  useEffect(() => {
    if (!playing || !total) return;
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const dt = now - last;
      last = now;
      setT((x) => Math.min(total, x + (dt * speed * total) / 5000));
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, total]);
  useEffect(() => {
    if (playing && t >= total) setPlaying(false);
  }, [t, playing, total]);

  const q = query.trim().toLowerCase();
  const matches = q ? Object.keys(layout.pos).filter((id) => `${nodes[id].name} ${nodes[id].detail} ${nodes[id].code}`.toLowerCase().includes(q)) : [];
  const center = (id: string) => {
    const p = layout.pos[id];
    if (p) flow.setCenter(p.x + WIDTH / 2, p.y + size(id) / 2, { zoom: flow.getZoom(), duration: 300 });
  };
  const goTo = (id: string | undefined) => {
    if (!id) return;
    setFocus(id);
    center(id);
  };

  useEffect(() => {
    if (playing && newest) center(newest);
  }, [newest]);

  useEffect(() => {
    const id = pendingCenter.current;
    if (id && layout.pos[id]) {
      pendingCenter.current = undefined;
      center(id);
    }
  }, [layout]);

  // Keyboard: arrows follow the arrows of the diagram, Enter shows the code, + / − expand / collapse, Esc deselects.
  useEffect(() => {
    const [childKey, parentKey, prevKey, nextKey] =
      dir === 'TB' ? ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'] : ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'];
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, button, select')) return;
      const cur = focus && layout.pos[focus] ? focus : undefined;
      const across = (id: string) => (dir === 'TB' ? layout.pos[id].y + size(id) / 2 : layout.pos[id].x);
      const along = (a: string, b: string) => (dir === 'TB' ? layout.pos[a].x - layout.pos[b].x : layout.pos[a].y - layout.pos[b].y);
      if (!cur) {
        if (e.key.startsWith('Arrow') && layout.pos[root]) goTo(root);
        else return;
      } else if (e.key === childKey) goTo(layout.shownEdges.filter((x) => x.from === cur).map((x) => x.to).sort(along)[0]);
      else if (e.key === parentKey) goTo(layout.shownEdges.find((x) => x.to === cur)?.from);
      else if (e.key === prevKey || e.key === nextKey) {
        const row = Object.keys(layout.pos).filter((id) => Math.abs(across(id) - across(cur)) < 1).sort(along);
        goTo(row[row.indexOf(cur) + (e.key === prevKey ? -1 : 1)]);
      } else if (e.key === 'Enter' && nodes[cur].code) setOpened((s) => toggled(s, cur));
      else if (e.key === 'Escape') setFocus(undefined);
      else if (canExpand(nodes[cur]) && ((e.key === '+' && !expanded.has(cur)) || (e.key === '-' && expanded.has(cur)))) toggle(nodes[cur]);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const flowNodes: (Box | More)[] = Object.entries(layout.pos).map(([id, position]): Box => {
    const n = nodes[id];
    const onThreads = paths.flatMap((p, i) => (p.has(id) ? [i] : []));
    const th = onThreads[0] ?? -1;
    const frame = shownThreads[th]?.frames.find((f) => f.id === id);
    return {
      id,
      type: 'method',
      position,
      width: WIDTH,
      height: size(id),
      data: {
        ...n,
        expanded: expanded.has(id),
        bps,
        callSites: new Set(layout.shownEdges.filter((e) => e.from === id).flatMap((e) => e.callSiteLines)),
        frameLine: frame?.line,
        topFrame: shownThreads[th]?.frames[0]?.id === id,
        paused: threads[0]?.frames[0]?.id === id,
        threads: onThreads,
        focused: focus === id,
        dim: !!q && !matches.includes(id),
        showCode: codeShown(id),
        dir,
        playing: active.has(id),
        waiting: playback && inTimeline.has(id) && !started.has(id),
        onToggle: () => toggle(n),
        onCode: () => setOpened((s) => toggled(s, id)),
      },
    };
  });
  for (const m of layout.more) {
    const groups = new Map<string, number>();
    for (const id of m.hidden) {
      const cls = nodes[id].detail.split('.').pop() || '?';
      groups.set(cls, (groups.get(cls) ?? 0) + 1);
    }
    flowNodes.push({
      id: m.id,
      type: 'more',
      position: { x: m.x, y: m.y },
      width: WIDTH,
      height: HEADER,
      data: {
        count: m.hidden.length,
        groups: [...groups].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, n]) => `${c} (${n})`).join(' · '),
        dir,
        onClick: () => setShowAll((s) => new Set(s).add(m.parent)),
      },
    });
  }

  const flowEdges: Edge[] = layout.shownEdges.map((e) => {
    const th = paths.findIndex((p) => p.has(e.from) && p.has(e.to));
    return {
      id: `${e.from}->${e.to}`,
      type: 'data',
      data: dotInto(e.to),
      source: e.from,
      target: e.to,
      animated: th >= 0 || active.has(e.to),
      label: e.viaHttp ? 'http' : e.viaMessage ? 'message' : undefined,
      markerEnd: { type: MarkerType.ArrowClosed },
      style: {
        strokeDasharray: e.viaHttp || e.viaMessage ? '2 4' : e.viaInterface ? '6 4' : undefined,
        stroke: th >= 0 ? threadColor(th) : undefined,
        strokeWidth: th >= 0 || active.has(e.to) ? 2.5 : 1.5,
      },
    };
  });
  for (const m of layout.more) flowEdges.push({ id: `${m.parent}->${m.id}`, source: m.parent, target: m.id, style: { strokeDasharray: '2 4' } });
  const nodesAndResponse: Node[] = [...flowNodes];
  if (layout.response && result) {
    nodesAndResponse.push({
      id: 'response',
      type: 'response',
      position: layout.response,
      width: WIDTH,
      height: RESPONSE_HEIGHT,
      data: { ...result, dir, onClick: () => setShowResponse(true) },
    });
    flowEdges.push({
      id: 'response-edge',
      source: root,
      target: 'response',
      label: 'returns',
      markerEnd: { type: MarkerType.ArrowClosed },
      style: { strokeDasharray: '2 4', stroke: result.ok ? '#009e73' : '#e51400' },
    });
  }

  const snapshot = (visibleOnly: boolean): SavedFlow => ({
    root,
    nodes: Object.values(nodes).filter((n) => !visibleOnly || layout.pos[n.id]),
    edges: visibleOnly ? layout.shownEdges : Object.values(edges),
    expanded: [...expanded],
    pinned: [...pinned],
    timeline: timeline.length ? timeline : undefined,
  });

  const exportPng = async () => {
    setExporting(true); // render every node, not just the ones on screen
    await new Promise((r) => setTimeout(r, 100));
    const rects = [...Object.keys(layout.pos).map((id) => ({ ...layout.pos[id], h: size(id) })), ...layout.more.map((m) => ({ x: m.x, y: m.y, h: HEADER }))];
    const minX = Math.min(...rects.map((r) => r.x));
    const minY = Math.min(...rects.map((r) => r.y));
    const width = Math.max(...rects.map((r) => r.x + WIDTH)) - minX + 80;
    const height = Math.max(...rects.map((r) => r.y + r.h)) - minY + 80;
    try {
      const dataUrl = await toPng(document.querySelector<HTMLElement>('.react-flow__viewport')!, {
        width,
        height,
        skipFonts: true,
        backgroundColor: getComputedStyle(document.querySelector('.flowlens')!).getPropertyValue('--vscode-editor-background') || '#1e1e1e',
        style: { width: `${width}px`, height: `${height}px`, transform: `translate(${40 - minX}px, ${40 - minY}px) scale(1)` },
      });
      vscode.postMessage({ type: 'flow:png', dataUrl });
    } finally {
      setExporting(false);
    }
  };

  // Readable first view: never zoom out so far that the names can't be read.
  useEffect(() => {
    if (root) setTimeout(() => flow.fitView({ maxZoom: 1, minZoom: 0.5 }), 50);
  }, [root, dir, focusMode && focus]);

  useEffect(() => {
    const top = threads[0]?.frames[0];
    if (top) center(top.id);
  }, [threads]);

  const sel = focus ? nodes[focus] : undefined;
  const expired = !!token.exp && token.exp < Date.now();
  const expiry = !token.exp ? '' : expired ? ' · expired' : ` · ${Math.max(1, Math.round((token.exp - Date.now()) / 60000))} min left`;
  const submitToken = () => {
    vscode.postMessage({ type: 'token:set', token: tokenInput });
    setTokenInput('');
  };
  const hasBody = !!target && !['GET', 'DELETE'].includes(target.verb);

  return (
    <div className={`${themeClass} shell`}>
      {showTree && (
        <aside className="tree">
          {layout.tree
            .filter((r) => !q || `${nodes[r.id].name} ${nodes[r.id].detail}`.toLowerCase().includes(q))
            .map((r) => {
              const n = nodes[r.id];
              return (
                <div
                  key={r.id}
                  className={r.id === focus ? 'row on' : 'row'}
                  style={{ paddingLeft: 6 + (q ? 0 : r.depth * 12) }}
                  title={`${n.name} ${n.detail}`}
                  onClick={() => {
                    if (r.parent) setShowAll((s) => new Set(s).add(r.parent!));
                    pendingCenter.current = r.id;
                    setFocus(r.id);
                  }}
                >
                  <span className="name">{short(n.name)}</span>
                  {n.error && <span className="fail">✖</span>}
                  {n.warnings && <span className="warn">⚠</span>}
                  {n.timing && <span className="t">{n.timing}</span>}
                </div>
              );
            })}
        </aside>
      )}
      <div className="canvas">
        <ReactFlow
          nodes={nodesAndResponse}
          edges={flowEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          onlyRenderVisibleElements={!exporting}
          minZoom={0.1}
          panOnScroll
          panOnScrollSpeed={1}
          zoomOnScroll={false}
          forceColorMode={scheme}
          onNodeClick={(_, n) => {
            if (n.type !== 'method') return;
            setFocus(n.id);
            setShowResponse(false);
          }}
          onPaneClick={() => setFocus(undefined)}
        >
          {!root && (
            <Panel position="top-center" className="hint">
              Pick an endpoint to draw the map.
            </Panel>
          )}
          <Panel position="top-left" className="toolbar main">
            <div className="row">
              <input
                className="search"
                placeholder="Find…"
                title="Search names and code of the boxes on screen (and the call tree). Enter = next match, Esc = clear. Arrow keys move between boxes."
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  hit.current = 0;
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && matches.length) goTo(matches[hit.current++ % matches.length]);
                  if (e.key === 'Escape') setQuery('');
                }}
              />
              {q && <span>{matches.length}</span>}
              <button
                className={mapView === 'code' ? 'primary' : undefined}
                title="Code map: this request on your code — methods in code order, with timings and SQL"
                onClick={() => mapView !== 'code' && vscode.postMessage({ type: 'view:map', view: 'code' })}
              >
                Code map
              </button>
              <button
                className={mapView === 'request' ? 'primary' : undefined}
                disabled={!canRequest}
                title={canRequest ? 'Request map: only the path this request took, slowest calls first, with database queries and times' : 'Run the endpoint first to get a request map'}
                onClick={() => mapView !== 'request' && vscode.postMessage({ type: 'view:map', view: 'request' })}
              >
                Request map
              </button>
              <div className="picker">
                <input
                  ref={pickInput}
                  className="search endpoint"
                  placeholder={target ? `▶ ${target.label}` : '▶ Run an endpoint… (Ctrl+K)'}
                  title="Pick an endpoint: its flow opens with the Run bar filled in (last body, saved token). Ctrl+K"
                  value={pick ?? ''}
                  onFocus={() => {
                    setPick('');
                    setPickHit(0);
                    vscode.postMessage({ type: 'endpoints:list' });
                  }}
                  onBlur={() => setPick(undefined)}
                  onChange={(e) => {
                    setPick(e.target.value);
                    setPickHit(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') setPickHit((h) => Math.min(h + 1, picks.length - 1));
                    if (e.key === 'ArrowUp') setPickHit((h) => Math.max(h - 1, 0));
                    if (e.key === 'Enter' && picks[pickHit]) choose(picks[pickHit].label);
                    if (e.key === 'Escape') e.currentTarget.blur();
                  }}
                />
                {pick !== undefined && (
                  <div className="picker-list nowheel">
                    {!endpointList && <div className="hint">Finding endpoints…</div>}
                    {endpointList && !picks.length && <div className="hint">No endpoint matches “{pick}”</div>}
                    {picks.map((e, i) => (
                      <div
                        key={e.label}
                        ref={(el) => void (i === pickHit && el?.scrollIntoView({ block: 'nearest' }))}
                        className={i === pickHit ? 'hit' : undefined}
                        title={e.recent ? 'Run recently: opens with what you sent last time' : undefined}
                        onMouseDown={(ev) => {
                          ev.preventDefault(); // keep focus until chosen
                          choose(e.label);
                        }}
                        onMouseEnter={() => setPickHit(i)}
                      >
                        {e.recent && '⏱ '}
                        <b>{e.label}</b> <span className="hint">{e.description}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="picker">
                <button
                  title="Saved runs (encrypted, 30 days): replay one, or tick two to compare before/after"
                  onClick={() => {
                    if (!showHistory) vscode.postMessage({ type: 'history:list' });
                    setShowHistory(!showHistory);
                    setShowPaths(false);
                    setTicked([]);
                  }}
                >
                  History
                </button>
                {showHistory && (
                  <div className="picker-list history nowheel">
                    <div className="hint">
                      {ticked.length === 2 ? (
                        <button
                          className="primary"
                          onClick={() => {
                            vscode.postMessage({ type: 'history:compare', ids: [ticked[0], ticked[1]] });
                            setShowHistory(false);
                          }}
                        >
                          Compare before → after
                        </button>
                      ) : (
                        'Click a run to replay it · tick two to compare'
                      )}
                      {rerun > 0 && ticked.length < 2 && (
                        <>
                          {' '}
                          <button title="Send the agent's saved test requests again" onClick={() => (vscode.postMessage({ type: 'plan:rerun' }), setShowHistory(false))}>
                            Rerun test plan ({rerun})
                          </button>
                        </>
                      )}
                    </div>
                    {!history && <div className="hint">Loading…</div>}
                    {history?.length === 0 && <div className="hint">No saved runs yet — ▶ Run an endpoint first.</div>}
                    {history?.map((r) => (
                      <div
                        key={r.id}
                        onClick={() => {
                          awaiting.current = true; // open its response (what was sent and answered) when it lands
                          vscode.postMessage({ type: 'history:open', id: r.id });
                          setShowHistory(false);
                        }}
                        title={r.agent ? 'Sent by an AI agent (flowlens_run)' : undefined}
                      >
                        <input
                          type="checkbox"
                          checked={ticked.includes(r.id)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setTicked(e.target.checked ? [...ticked.slice(-1), r.id] : ticked.filter((t) => t !== r.id))}
                        />{' '}
                        {r.agent && '🤖 '}
                        <b>{r.label}</b>{' '}
                        <span className={r.ok ? 'hint' : 'bad'}>
                          {new Date(r.at).toLocaleString()} · {r.ms} ms · {r.recorded === false ? 'not recorded' : `${r.sql} SQL`}
                          {r.commit ? ` · ${r.commit}${r.changed ? '*' : ''}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="picker">
                <button
                  title="Happy paths: the agent scans the code, fills bodies, then you click a step to run it."
                  onClick={() => {
                    if (!showPaths) vscode.postMessage({ type: 'paths:open' });
                    setShowPaths(!showPaths);
                    setShowHistory(false);
                  }}
                >
                  Happy paths
                </button>
                {showPaths && (
                  <div className="picker-list history nowheel">
                    <div className="hint">
                      <button className="primary" onClick={() => vscode.postMessage({ type: 'paths:scan' })}>
                        Scan
                      </button>{' '}
                      <button onClick={() => vscode.postMessage({ type: 'paths:ask' })}>Ask agent</button>{' '}
                      {rerun > 0 && (
                        <button title="Send the agent's saved test requests again" onClick={() => vscode.postMessage({ type: 'plan:rerun' })}>
                          Rerun ({rerun})
                        </button>
                      )}
                      {' · '}Agent scans the code and fills bodies. Click a step to run it. FlowLens keeps the token.
                    </div>
                    {!happy && <div className="hint">Finding endpoints…</div>}
                    {happy?.length === 0 && <div className="hint">{rerun ? 'The agent’s requests are saved. Click Rerun to send them again.' : 'No HTTP endpoints found.'}</div>}
                    {happy?.map((s) => (
                      <div
                        key={s.label}
                        title={s.needs ? `Needs ${s.needs} — click to open the Run bar` : 'Run this endpoint'}
                        onClick={() => {
                          awaiting.current = true;
                          vscode.postMessage({ type: 'paths:run', label: s.label });
                          setShowPaths(false);
                        }}
                      >
                        <b>{s.label}</b>{' '}
                        <span className="hint">{s.summary ?? (s.needs ? `needs ${s.needs}` : 'ready')}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {rec && (
                <button
                  title={`Does ${rec.url} send recordings to FlowLens? Click to check again.`}
                  onClick={() => {
                    setShowRec(true);
                    vscode.postMessage({ type: 'rec:check' });
                  }}
                >
                  <span className={rec.state === 'on' ? 'ok' : rec.state === 'off' ? 'bad' : 'hint'}>●</span>{' '}
                  {{ on: 'Recording on', off: 'Recording off', down: 'App not running', checking: 'Checking…' }[rec.state]}
                </button>
              )}
              <label title="List of every call, as a tree">
                <input type="checkbox" checked={showTree} onChange={(e) => setShowTree(e.target.checked)} /> Tree
              </label>
              <label title="Show only the path to the selected box and its calls">
                <input type="checkbox" checked={focusMode} onChange={(e) => setFocusMode(e.target.checked)} /> Focus
              </label>
              <label title="Show the code inside every box">
                <input type="checkbox" checked={allCode} onChange={(e) => setAllCode(e.target.checked)} /> Code
              </label>
              <label title="Hide logging, mapping, guard and result-helper calls (add your own in the flowlens.hideCalls setting)">
                <input type="checkbox" checked={hideNoise} onChange={(e) => setHideNoise(e.target.checked)} /> Hide noise
              </label>
              <label>
                <input type="checkbox" checked={showExternal} onChange={(e) => setShowExternal(e.target.checked)} /> External calls
              </label>
              <label title="Show middleware, filters and MediatR pipeline behaviors">
                <input type="checkbox" checked={showPipeline} onChange={(e) => setShowPipeline(e.target.checked)} /> Pipeline
              </label>
              <button
                title="Switch between top-to-bottom and left-to-right"
                onClick={() => {
                  const next = dir === 'TB' ? 'LR' : 'TB';
                  localStorage.setItem('flowlens.dir', next);
                  setDir(next);
                }}
              >
                {dir === 'TB' ? '↓ Down' : '→ Right'}
              </button>
              <button title="Save as .flowlens.json (commit it to share)" onClick={() => vscode.postMessage({ type: 'flow:save', flow: snapshot(false) })}>
                Save
              </button>
              <button title="Copy as Mermaid (for PRs, issues, docs)" onClick={() => vscode.postMessage({ type: 'flow:mermaid', flow: snapshot(true) })}>
                Mermaid
              </button>
              <button title="Export as PNG image" onClick={exportPng}>
                PNG
              </button>
              {!inBrowser && (
                <button title="Open this diagram in your web browser" onClick={() => vscode.postMessage({ type: 'view:browser' })}>
                  Browser
                </button>
              )}
              {ai && (
                <>
                  <button title="Ask AI to explain the flow on screen" onClick={() => vscode.postMessage({ type: 'flow:ai', mode: 'explain', flow: snapshot(true) })}>
                    Explain
                  </button>
                  <button title="Ask AI a question about the flow on screen" onClick={() => vscode.postMessage({ type: 'flow:ai', mode: 'ask', flow: snapshot(true) })}>
                    Ask…
                  </button>
                </>
              )}
              <button
                title={theme === 'auto' ? 'Theme: follows your editor (click to change)' : `Theme: ${theme} (click to change)`}
                onClick={() => {
                  const next = THEMES[theme][1];
                  localStorage.setItem('flowlens.theme', next);
                  setTheme(next);
                }}
              >
                {THEMES[theme][0]}
              </button>
            </div>
            {showRec && rec && (rec.state === 'off' || rec.state === 'down') && (
              <div className="row hint">
                {rec.state === 'down'
                  ? `Nothing answers at ${rec.url}. Start your app.`
                  : attach
                    ? `${rec.url} answers but sends no recordings. Restart your app in a new terminal (or press F5).`
                    : `${rec.url} answers but sends no recordings. Your app needs the one-time recording setup.`}
                {(attach || rec.state === 'down') && <button onClick={() => vscode.postMessage({ type: 'terminal:new' })}>Open terminal</button>}
                {rec.state === 'off' && <button onClick={() => vscode.postMessage({ type: 'setup:copy' })}>{attach ? 'Docker / other machine?' : 'Copy setup'}</button>}
                <button onClick={() => vscode.postMessage({ type: 'rec:check' })}>Check again</button>
                <button className="link" onClick={() => setShowRec(false)}>✕</button>
              </div>
            )}
            {note && <div className="row hint">📊 {note}</div>}
            {!target && (
              <div className="row">
                <button
                  className={expired ? 'bad-btn' : undefined}
                  title={`Token sent as "Authorization: Bearer …" (localhost only, kept in the editor's secret storage). Click to ${showToken ? 'close' : 'paste, show or clear it'}.`}
                  onClick={() => setShowToken(!showToken)}
                >
                  🔑 {token.preview ? `${token.preview}${expiry}` : 'No token'}
                </button>
              </div>
            )}
            {target && (
              <div className="row">
                <select value={target.verb} onChange={(e) => setTarget({ ...target, verb: e.target.value })}>
                  {VERBS.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
                <input className="url" value={target.url} title="Only addresses on this machine (localhost)" onChange={(e) => setTarget({ ...target, url: e.target.value })} />
                {hasBody && <button onClick={() => setShowBody(!showBody)}>Body</button>}
                <select value={target.times} title="How many times (more = steadier averages)" onChange={(e) => setTarget({ ...target, times: Number(e.target.value) })}>
                  {[1, 10, 50].map((n) => (
                    <option key={n} value={n}>
                      {n}×
                    </option>
                  ))}
                </select>
                <button
                  className="primary"
                  disabled={running}
                  onClick={() => {
                    setRunning(true);
                    setResult(undefined);
                    awaiting.current = true;
                    vscode.postMessage({ type: 'request:run', request: target });
                  }}
                >
                  {running ? 'Running…' : '▶ Run'}
                </button>
                <button
                  className={expired ? 'bad-btn' : undefined}
                  title={`Token sent as "Authorization: Bearer …" (localhost only, kept in the editor's secret storage). Click to ${showToken ? 'close' : 'paste, show or clear it'}.`}
                  onClick={() => setShowToken(!showToken)}
                >
                  🔑 {token.preview ? `${token.preview}${expiry}` : 'No token'}
                </button>
                {result && <span className={result.ok ? 'ok' : 'bad'}>{result.summary}</span>}
                {result?.sent && <button onClick={() => setShowResponse(true)}>Response</button>}
              </div>
            )}
            {showToken && (
              <div className="row">
                <input
                  className="url"
                  type="password"
                  placeholder="Paste a token, then Enter"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && submitToken()}
                />
                <button className="primary" disabled={!tokenInput.trim()} onClick={submitToken}>
                  Save token
                </button>
                {token.preview && (
                  <>
                    <button onClick={() => (token.full ? setToken({ ...token, full: undefined }) : vscode.postMessage({ type: 'token:reveal' }))}>{token.full ? 'Hide' : 'Show'}</button>
                    {token.full && <button onClick={() => vscode.postMessage({ type: 'copy', text: token.full! })}>Copy</button>}
                    <button onClick={() => vscode.postMessage({ type: 'token:set', token: '' })}>Clear</button>
                  </>
                )}
                <span className="hint">
                  {token.preview ? 'Saved — sent with every run.' : 'None saved — runs go without one.'} Tip: ▶ Run your login endpoint and its token is saved for you.
                </span>
              </div>
            )}
            {showToken && token.full && <code className="token-full">{token.full}</code>}
            {hasBody && showBody && (
              <textarea className="body nowheel" spellCheck={false} value={target.body} onChange={(e) => setTarget({ ...target, body: e.target.value })} />
            )}
            {result?.needsToken && <div className="row bad">The app said “not allowed” (401/403), so this endpoint needs a token: paste one under 🔑, or ▶ Run your login endpoint first.</div>}
            {result?.sent && !result.recorded && (
              <div className="row hint">
                {attach ? (
                  <>
                    No recording arrived, so no timings yet. Restart your app in a new terminal (or start debugging) so FlowLens can watch it — no setup needed.
                    <button onClick={() => vscode.postMessage({ type: 'terminal:new' })}>Open terminal</button>
                    <button className="link" onClick={() => vscode.postMessage({ type: 'setup:copy' })}>
                      Docker / other machine?
                    </button>
                  </>
                ) : (
                  <>
                    No recording arrived, so no timings or animation yet — your app needs the recording setup (one time).
                    <button onClick={() => vscode.postMessage({ type: 'setup:copy' })}>Copy setup</button>
                  </>
                )}
              </div>
            )}
            {layout.chain.length > 1 && (
              <div className="row crumbs">
                {layout.chain.map((id, i) => (
                  <span key={id}>
                    {i > 0 && '› '}
                    <button className="link" onClick={() => goTo(id)}>
                      {short(nodes[id].name)}
                    </button>
                  </span>
                ))}
              </div>
            )}
          </Panel>
          <Panel position="top-right" className="side">
            {threads.length > 1 && (
              <div className="toolbar legend">
                <label>
                  <input type="checkbox" checked={allThreads} onChange={(e) => setAllThreads(e.target.checked)} /> All threads ({threads.length})
                </label>
                {shownThreads.map((th, i) => (
                  <div key={th.id}>
                    <span className="swatch" style={{ background: threadColor(i) }}>
                      {i + 1}
                    </span>
                    {i === 0 ? '⏸ ' : ''}
                    {th.name}
                  </div>
                ))}
              </div>
            )}
            {showResponse && result?.sent && (
              <div className="toolbar details nowheel">
                <div className="row">
                  <b className="name">Response</b>
                  <button onClick={() => vscode.postMessage({ type: 'copy', text: result.body })}>Copy body</button>
                  <button title="Close" onClick={() => setShowResponse(false)}>
                    ✕
                  </button>
                </div>
                <div className={result.ok ? 'ok' : 'bad'}>{result.summary}</div>
                <pre className="snippet big">{result.body || '(empty body)'}</pre>
                <details>
                  <summary>Response headers</summary>
                  <pre className="snippet">{result.headers}</pre>
                </details>
                <details>
                  <summary>What was sent</summary>
                  <pre className="snippet">{result.sent}</pre>
                </details>
              </div>
            )}
            {sel && !(showResponse && result?.sent) && (
              <div className="toolbar details nowheel">
                <div className="row">
                  <b className="name">{sel.name}</b>
                  <button title="Close" onClick={() => setFocus(undefined)}>
                    ✕
                  </button>
                </div>
                <div className="detail">{sel.detail}</div>
                {sel.stats && (
                  <div>
                    {sel.stats.calls}× per request · avg {sel.stats.avg} ms · min {sel.stats.min} · max {sel.stats.max}
                  </div>
                )}
                {!!sel.heat && <div>Own time: {Math.round(sel.heat * 100)}% of the slowest box</div>}
                {sel.error && <div className="bad">✖ {sel.error}</div>}
                {sel.warnings?.map((w) => (
                  <div key={w}>⚠ {w}</div>
                ))}
                {sel.spanOnly ? (
                  sel.code && <pre className="snippet">{sel.code}</pre>
                ) : (
                  <>
                    <div className="detail">
                      {decodeURIComponent(sel.uri.split('/').pop() ?? '')}:{sel.range.start + 1}
                    </div>
                    <div className="row">
                      <button onClick={() => vscode.postMessage({ type: 'node:open', id: sel.id })}>Open code</button>
                      {sel.code && <button onClick={() => setOpened((s) => toggled(s, sel.id))}>{codeShown(sel.id) ? 'Hide code' : 'Show code'}</button>}
                    </div>
                  </>
                )}
              </div>
            )}
          </Panel>
          {total > 0 && (
            <Panel position="bottom-center" className="toolbar player">
              <button title="Back to the start" onClick={() => (setT(0), setPlaying(false))}>
                ⏮
              </button>
              <button
                className="primary"
                title="Replay the recorded request: boxes light up while they run"
                onClick={() => {
                  if (t >= total) setT(0);
                  setPlaying(!playing);
                }}
              >
                {playing ? '⏸' : '▶'}
              </button>
              <button title="Jump to the end" onClick={() => (setT(total), setPlaying(false))}>
                ⏭
              </button>
              <select value={speed} title="Speed" onChange={(e) => setSpeed(Number(e.target.value))}>
                {[0.1, 0.25, 0.5, 1, 2].map((s) => (
                  <option key={s} value={s}>
                    {s}×
                  </option>
                ))}
              </select>
              <input type="range" min={0} max={total} step={total / 500} value={t} onChange={(e) => (setPlaying(false), setT(Number(e.target.value)))} />
              <span className="clock">
                {t.toFixed(1)} / {total.toFixed(1)} ms
              </span>
            </Panel>
          )}
          <Background />
          <Controls showInteractive={false} />
          <MiniMap pannable zoomable />
        </ReactFlow>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <ReactFlowProvider>
    <Flow />
  </ReactFlowProvider>,
);
