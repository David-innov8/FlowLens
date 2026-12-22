import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import dagre from '@dagrejs/dagre';
import { toPng } from 'html-to-image';
import '@xyflow/react/dist/style.css';
import './style.css';
import type { CallEdge, MethodNode, SavedFlow, ThreadStack, ToExtension, ToWebview } from '../src/types';

declare function acquireVsCodeApi(): { postMessage(msg: ToExtension): void };
const vscode = acquireVsCodeApi();

const WIDTH = 460;
const LINE = 17;
const HEADER = 34;
const MAX_LINES = 20;
const SCROLLBAR = 16;
const heightOf = (n: MethodNode) =>
  n.code ? HEADER + Math.min(n.code.split('\n').length, MAX_LINES) * LINE + 8 + SCROLLBAR : HEADER;
const THREAD_COLORS = [
  'var(--vscode-charts-orange, orange)',
  'var(--vscode-charts-blue, #3794ff)',
  'var(--vscode-charts-green, #89d185)',
  'var(--vscode-charts-purple, #b180d7)',
  'var(--vscode-charts-red, #f14c4c)',
  'var(--vscode-charts-yellow, #cca700)',
];
const threadColor = (i: number) => THREAD_COLORS[i % THREAD_COLORS.length];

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
  colors: string[]; // one per thread that passes through this box
  onToggle: () => void;
};
type Box = Node<BoxData, 'method'>;

function MethodBox({ data: d }: NodeProps<Box>) {
  const cls = ['box', d.paused && 'paused', d.external && 'external', d.spanOnly && 'span'].filter(Boolean).join(' ');
  return (
    <div className={cls} style={d.colors.length ? { borderColor: d.colors[0] } : undefined}>
      <Handle type="target" position={Position.Top} />
      <div
        className="header"
        title={d.spanOnly ? 'Recorded span (no matching code)' : 'Double-click to open in editor'}
        onDoubleClick={() => !d.spanOnly && vscode.postMessage({ type: 'node:open', id: d.id })}
      >
        <span className="name">
          {d.isInterface && '◇ '}
          {d.name}
          <span className="detail"> {d.detail}</span>
        </span>
        {d.colors.length > 1 && d.colors.map((c) => <span key={c} className="swatch" style={{ background: c }} />)}
        {d.timing && <span className="timing">{d.timing}</span>}
        {!d.external && !d.spanOnly && d.detail !== 'middleware' && d.detail !== 'filter' && (
          <button onClick={d.onToggle} title={d.expanded ? 'Collapse' : 'Show calls'}>
            {d.expanded ? '−' : '+'}
          </button>
        )}
      </div>
      {d.code && (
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
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

const nodeTypes = { method: MethodBox };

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
  const [exporting, setExporting] = useState(false);
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('flowlens.theme') as Theme) || 'auto');
  const [, rerender] = useState(0);
  const loaded = useRef(new Set<string>());
  const flow = useReactFlow();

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
    const onMessage = ({ data: m }: MessageEvent<ToWebview>) => {
      if (m.type === 'graph:init') {
        setRoot(m.node.id);
        setNodes({ [m.node.id]: m.node });
        setEdges({});
        setExpanded(new Set([m.node.id]));
        setPinned(new Set());
        loaded.current = new Set([m.node.id]);
        vscode.postMessage({ type: 'node:expand', id: m.node.id });
      } else if (m.type === 'graph:load') {
        setRoot(m.flow.root);
        setNodes(Object.fromEntries(m.flow.nodes.map((n) => [n.id, n])));
        setEdges(Object.fromEntries(m.flow.edges.map((e) => [`${e.from}->${e.to}`, e])));
        setExpanded(new Set(m.flow.expanded));
        setPinned(new Set(m.flow.pinned));
        loaded.current = new Set(m.flow.expanded);
      } else if (m.type === 'graph:add') {
        setNodes((ns) => ({ ...ns, ...Object.fromEntries(m.nodes.map((n) => [n.id, n])) }));
        setEdges((es) => ({ ...Object.fromEntries(m.edges.map((e) => [`${e.from}->${e.to}`, e])), ...es }));
      } else if (m.type === 'breakpoints:update') {
        setBps(new Set(m.breakpoints.map((b) => `${b.uri}#${b.line}`)));
      } else if (m.type === 'debug:stack') {
        setThreads(m.threads);
        setPinned((p) => new Set([...p, ...m.threads.flatMap((t) => t.frames.map((f) => f.id))]));
      } else if (m.type === 'debug:clear') {
        setThreads([]);
      }
    };
    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const toggle = (n: MethodNode) => {
    const open = !expanded.has(n.id);
    setExpanded((s) => {
      const next = new Set(s);
      if (open) next.add(n.id);
      else next.delete(n.id);
      return next;
    });
    if (open && (n.isInterface || !loaded.current.has(n.id))) {
      loaded.current.add(n.id);
      vscode.postMessage({ type: 'node:expand', id: n.id });
    }
  };

  // Visible = reachable from root (or a debug frame / middleware head) through expanded nodes.
  const layout = useMemo(() => {
    const allowed = (id: string) =>
      !!nodes[id] && (showExternal || !nodes[id].external) && (showPipeline || !nodes[id].pipeline);
    const isShown = (e: CallEdge) =>
      allowed(e.from) &&
      allowed(e.to) &&
      !(showPipeline && e.bypassPipeline) &&
      (expanded.has(e.from) || pinned.has(e.to) || (nodes[e.from]?.pipeline && !e.callSiteLines.length));
    const preRoots = showPipeline
      ? Object.values(nodes)
          .filter((n) => n.pipeline && !Object.values(edges).some((e) => e.to === n.id && allowed(e.from)))
          .map((n) => n.id)
      : [];
    const visible = new Set([root, ...pinned, ...preRoots].filter(allowed));
    const queue = [...visible];
    while (queue.length) {
      const id = queue.pop()!;
      for (const e of Object.values(edges)) {
        if (e.from === id && isShown(e) && !visible.has(e.to)) {
          visible.add(e.to);
          queue.push(e.to);
        }
      }
    }
    const shownEdges = Object.values(edges).filter((e) => visible.has(e.from) && visible.has(e.to) && isShown(e));

    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: 'TB', nodesep: 40, ranksep: 70 });
    g.setDefaultEdgeLabel(() => ({}));
    visible.forEach((id) => g.setNode(id, { width: WIDTH, height: heightOf(nodes[id]) }));
    shownEdges.forEach((e) => g.setEdge(e.from, e.to));
    dagre.layout(g);
    const pos: Record<string, { x: number; y: number }> = {};
    visible.forEach((id) => {
      const { x, y } = g.node(id);
      pos[id] = { x: x - WIDTH / 2, y: y - heightOf(nodes[id]) / 2 };
    });
    return { pos, shownEdges };
  }, [root, nodes, edges, expanded, pinned, showExternal, showPipeline]);

  // One path per thread: its frames plus interface nodes sitting between two of its frames.
  const shownThreads = allThreads ? threads : threads.slice(0, 1);
  const paths = shownThreads.map((t) => {
    const ids = new Set(t.frames.map((f) => f.id));
    for (const n of Object.values(nodes)) {
      const between = (dir: 'in' | 'out') =>
        layout.shownEdges.some((e) => (dir === 'in' ? e.to === n.id && ids.has(e.from) : e.from === n.id && ids.has(e.to)));
      if (n.isInterface && between('in') && between('out')) ids.add(n.id);
    }
    return ids;
  });

  const flowNodes: Box[] = Object.entries(layout.pos).map(([id, position]) => {
    const n = nodes[id];
    const onThreads = paths.flatMap((p, i) => (p.has(id) ? [i] : []));
    const t = onThreads[0] ?? -1;
    const frame = shownThreads[t]?.frames.find((f) => f.id === id);
    return {
      id,
      type: 'method',
      position,
      width: WIDTH,
      height: heightOf(n),
      data: {
        ...n,
        expanded: expanded.has(id),
        bps,
        callSites: new Set(layout.shownEdges.filter((e) => e.from === id).flatMap((e) => e.callSiteLines)),
        frameLine: frame?.line,
        topFrame: shownThreads[t]?.frames[0]?.id === id,
        paused: threads[0]?.frames[0]?.id === id,
        colors: onThreads.map(threadColor),
        onToggle: () => toggle(n),
      },
    };
  });

  const flowEdges: Edge[] = layout.shownEdges.map((e) => {
    const t = paths.findIndex((p) => p.has(e.from) && p.has(e.to));
    return {
      id: `${e.from}->${e.to}`,
      source: e.from,
      target: e.to,
      animated: t >= 0,
      label: e.viaHttp ? 'http' : e.viaMessage ? 'message' : undefined,
      markerEnd: { type: MarkerType.ArrowClosed },
      style: {
        strokeDasharray: e.viaHttp || e.viaMessage ? '2 4' : e.viaInterface ? '6 4' : undefined,
        stroke: t >= 0 ? threadColor(t) : undefined,
        strokeWidth: t >= 0 ? 2.5 : 1.5,
      },
    };
  });

  const snapshot = (visibleOnly: boolean): SavedFlow => ({
    root,
    nodes: Object.values(nodes).filter((n) => !visibleOnly || layout.pos[n.id]),
    edges: visibleOnly ? layout.shownEdges : Object.values(edges),
    expanded: [...expanded],
    pinned: [...pinned],
  });

  const exportPng = async () => {
    setExporting(true); // render every node, not just the ones on screen
    await new Promise((r) => setTimeout(r, 100));
    const ids = Object.keys(layout.pos);
    const minX = Math.min(...ids.map((id) => layout.pos[id].x));
    const minY = Math.min(...ids.map((id) => layout.pos[id].y));
    const width = Math.max(...ids.map((id) => layout.pos[id].x + WIDTH)) - minX + 80;
    const height = Math.max(...ids.map((id) => layout.pos[id].y + heightOf(nodes[id]))) - minY + 80;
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

  useEffect(() => {
    if (root) setTimeout(() => flow.fitView({ maxZoom: 1 }), 50);
  }, [root]);

  useEffect(() => {
    const top = threads[0]?.frames[0];
    const p = top && layout.pos[top.id];
    if (p) flow.setCenter(p.x + WIDTH / 2, p.y + heightOf(nodes[top.id]) / 2, { zoom: flow.getZoom(), duration: 300 });
  }, [threads]);

  return (
    <div className={themeClass}>
    <ReactFlow
      nodes={flowNodes}
      edges={flowEdges}
      nodeTypes={nodeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      onlyRenderVisibleElements={!exporting}
      minZoom={0.1}
      forceColorMode={scheme}
    >
      <Panel position="top-left" className="toolbar">
        <label>
          <input type="checkbox" checked={showExternal} onChange={(e) => setShowExternal(e.target.checked)} /> External calls
        </label>
        <label title="Show middleware, filters and MediatR pipeline behaviors">
          <input type="checkbox" checked={showPipeline} onChange={(e) => setShowPipeline(e.target.checked)} /> Pipeline
        </label>
        <button title="Save as .flowlens.json (commit it to share)" onClick={() => vscode.postMessage({ type: 'flow:save', flow: snapshot(false) })}>
          Save
        </button>
        <button title="Copy as Mermaid (for PRs, issues, docs)" onClick={() => vscode.postMessage({ type: 'flow:mermaid', flow: snapshot(true) })}>
          Mermaid
        </button>
        <button title="Export as PNG image" onClick={exportPng}>
          PNG
        </button>
        <button title="Ask AI to explain the flow on screen" onClick={() => vscode.postMessage({ type: 'flow:ai', mode: 'explain', flow: snapshot(true) })}>
          Explain
        </button>
        <button title="Ask AI a question about the flow on screen" onClick={() => vscode.postMessage({ type: 'flow:ai', mode: 'ask', flow: snapshot(true) })}>
          Ask…
        </button>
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
      </Panel>
      {threads.length > 1 && (
        <Panel position="top-right" className="toolbar legend">
          <label>
            <input type="checkbox" checked={allThreads} onChange={(e) => setAllThreads(e.target.checked)} /> All threads ({threads.length})
          </label>
          {shownThreads.map((t, i) => (
            <div key={t.id}>
              <span className="swatch" style={{ background: threadColor(i) }} />
              {i === 0 ? '⏸ ' : ''}
              {t.name}
            </div>
          ))}
        </Panel>
      )}
      <Background />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable />
    </ReactFlow>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <ReactFlowProvider>
    <Flow />
  </ReactFlowProvider>,
);
