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
import '@xyflow/react/dist/style.css';
import './style.css';
import type { CallEdge, Frame, MethodNode, ToExtension, ToWebview } from '../src/types';

declare function acquireVsCodeApi(): { postMessage(msg: ToExtension): void };
const vscode = acquireVsCodeApi();

const WIDTH = 460;
const LINE = 17;
const HEADER = 34;
const MAX_LINES = 20;
const SCROLLBAR = 16;
const heightOf = (n: MethodNode) =>
  n.code ? HEADER + Math.min(n.code.split('\n').length, MAX_LINES) * LINE + 8 + SCROLLBAR : HEADER;

type BoxData = MethodNode & {
  expanded: boolean;
  bps: Set<string>;
  callSites: Set<number>;
  frameLine?: number;
  paused: boolean;
  onPath: boolean;
  onToggle: () => void;
};
type Box = Node<BoxData, 'method'>;

function MethodBox({ data: d }: NodeProps<Box>) {
  const cls = ['box', d.paused && 'paused', d.onPath && 'path', d.external && 'external'].filter(Boolean).join(' ');
  return (
    <div className={cls}>
      <Handle type="target" position={Position.Top} />
      <div className="header" title="Double-click to open in editor" onDoubleClick={() => vscode.postMessage({ type: 'node:open', id: d.id })}>
        <span className="name">
          {d.isInterface && '◇ '}
          {d.name}
          <span className="detail"> {d.detail}</span>
        </span>
        {!d.external && (
          <button onClick={d.onToggle} title={d.expanded ? 'Collapse' : 'Show calls'}>
            {d.expanded ? '−' : '+'}
          </button>
        )}
      </div>
      {d.code && (
        <pre className="code nowheel">
          {d.code.split('\n').map((text, i) => {
            const line = d.range.start + i;
            const lineCls = line === d.frameLine ? (d.paused ? 'top' : 'frame') : d.callSites.has(line) ? 'call' : '';
            return (
              <div key={i} className={lineCls}>
                <span
                  className={d.bps.has(`${d.uri}#${line}`) ? 'ln bp' : 'ln'}
                  title="Toggle breakpoint"
                  onClick={() => vscode.postMessage({ type: 'breakpoint:toggle', uri: d.uri, line })}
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
  const [frames, setFrames] = useState<Frame[]>([]);
  const [bps, setBps] = useState(new Set<string>());
  const [showExternal, setShowExternal] = useState(false);
  const loaded = useRef(new Set<string>());
  const flow = useReactFlow();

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
      } else if (m.type === 'graph:add') {
        setNodes((ns) => ({ ...ns, ...Object.fromEntries(m.nodes.map((n) => [n.id, n])) }));
        setEdges((es) => ({ ...Object.fromEntries(m.edges.map((e) => [`${e.from}->${e.to}`, e])), ...es }));
      } else if (m.type === 'breakpoints:update') {
        setBps(new Set(m.breakpoints.map((b) => `${b.uri}#${b.line}`)));
      } else if (m.type === 'debug:stack') {
        setFrames(m.frames);
        setPinned((p) => new Set([...p, ...m.frames.map((f) => f.id)]));
      } else if (m.type === 'debug:clear') {
        setFrames([]);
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

  // Visible = reachable from root (or a debug frame) through expanded nodes.
  const layout = useMemo(() => {
    const isShown = (e: CallEdge) =>
      (expanded.has(e.from) || pinned.has(e.to)) && !!nodes[e.to] && (showExternal || !nodes[e.to].external);
    const visible = new Set([root, ...pinned].filter((id) => nodes[id]));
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
  }, [root, nodes, edges, expanded, pinned, showExternal]);

  const stackIds = new Set(frames.map((f) => f.id));
  const onPath = new Set(stackIds);
  for (const n of Object.values(nodes)) {
    const { shownEdges } = layout;
    if (n.isInterface && shownEdges.some((e) => e.to === n.id && stackIds.has(e.from)) && shownEdges.some((e) => e.from === n.id && stackIds.has(e.to)))
      onPath.add(n.id);
  }

  const flowNodes: Box[] = Object.entries(layout.pos).map(([id, position]) => {
    const n = nodes[id];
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
        frameLine: frames.find((f) => f.id === id)?.line,
        paused: frames[0]?.id === id,
        onPath: onPath.has(id),
        onToggle: () => toggle(n),
      },
    };
  });

  const flowEdges: Edge[] = layout.shownEdges.map((e) => {
    const hot = onPath.has(e.from) && onPath.has(e.to);
    return {
      id: `${e.from}->${e.to}`,
      source: e.from,
      target: e.to,
      animated: hot,
      markerEnd: { type: MarkerType.ArrowClosed },
      style: {
        strokeDasharray: e.viaInterface ? '6 4' : undefined,
        stroke: hot ? 'var(--vscode-charts-orange, orange)' : undefined,
        strokeWidth: hot ? 2.5 : 1.5,
      },
    };
  });

  useEffect(() => {
    if (root) setTimeout(() => flow.fitView({ maxZoom: 1 }), 50);
  }, [root]);

  useEffect(() => {
    const top = frames[0] && layout.pos[frames[0].id];
    if (top) flow.setCenter(top.x + WIDTH / 2, top.y + heightOf(nodes[frames[0].id]) / 2, { zoom: flow.getZoom(), duration: 300 });
  }, [frames]);

  return (
    <ReactFlow
      nodes={flowNodes}
      edges={flowEdges}
      nodeTypes={nodeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      onlyRenderVisibleElements
      minZoom={0.1}
      forceColorMode={document.body.classList.contains('vscode-light') ? 'light' : 'dark'}
    >
      <Panel position="top-left">
        <label className="toolbar">
          <input type="checkbox" checked={showExternal} onChange={(e) => setShowExternal(e.target.checked)} /> Show external calls
        </label>
      </Panel>
      <Background />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable />
    </ReactFlow>
  );
}

createRoot(document.getElementById('root')!).render(
  <ReactFlowProvider>
    <Flow />
  </ReactFlowProvider>,
);
