export type MethodNode = {
  id: string; // uri#startLine
  name: string;
  detail: string;
  uri: string;
  range: { start: number; end: number }; // 0-based lines
  code: string;
  external: boolean;
  isInterface: boolean;
  pipeline?: boolean; // middleware, filter or MediatR pipeline behavior
  spanOnly?: boolean; // recorded span with no matching code (DB query, outgoing HTTP, ...)
  timing?: string; // recorded runs: "×2 · 14.2 ms"
  heat?: number; // 0–1: share of the slowest box's own time (recorded runs)
  warnings?: string[]; // e.g. "same SQL ran 12× in one request"
};

export type CallEdge = {
  from: string;
  to: string;
  callSiteLines: number[];
  viaInterface?: boolean;
  viaMessage?: boolean;
  viaHttp?: boolean;
  bypassPipeline?: boolean; // direct edge hidden when the Pipeline toggle is on
};

export type Frame = { id: string; line: number };
export type ThreadStack = { id: number; name: string; frames: Frame[] };

export type SavedFlow = {
  root: string;
  nodes: MethodNode[];
  edges: CallEdge[];
  expanded: string[];
  pinned: string[];
};

export type ToWebview =
  | { type: 'graph:init'; node: MethodNode }
  | { type: 'graph:load'; flow: SavedFlow }
  | { type: 'graph:add'; nodes: MethodNode[]; edges: CallEdge[] }
  | { type: 'breakpoints:update'; breakpoints: { uri: string; line: number }[] }
  | { type: 'debug:stack'; threads: ThreadStack[] } // first = focused thread
  | { type: 'debug:clear' }
  | { type: 'graph:refresh'; moved: { from: string; node: MethodNode }[] } // code changed on disk
  | { type: 'config'; ai: boolean };

export type ToExtension =
  | { type: 'ready' }
  | { type: 'node:expand'; id: string }
  | { type: 'node:open'; id: string }
  | { type: 'breakpoint:toggle'; uri: string; line: number }
  | { type: 'flow:save'; flow: SavedFlow }
  | { type: 'flow:mermaid'; flow: SavedFlow }
  | { type: 'flow:png'; dataUrl: string }
  | { type: 'flow:ai'; mode: 'explain' | 'ask'; flow: SavedFlow };
