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
  error?: string; // recorded runs: "2 of 10 runs failed: Object reference not set…"
  stats?: { calls: number; avg: number; min: number; max: number }; // recorded runs, ms per call
};

// Recorded run, for playback: when each box was busy (ms from the start of the request).
export type Step = { id: string; start: number; end: number; error?: boolean };
export type TestRequest = { label: string; verb: string; url: string; body: string; times: number };
export type RunResult = {
  summary: string; // "10× 200 · avg 41 ms · with token"
  ok: boolean;
  body: string; // last response body, JSON pretty-printed
  headers: string; // last response headers, one per line
  sent: string; // what was sent (token shortened); empty = nothing reached the app
  recorded: boolean;
  needsToken?: boolean; // got 401/403
  created?: string; // id or Location after a create, so a follow-up GET can use it
};
/** A run kept in encrypted editor storage for before/after; agent = sent by an AI agent through flowlens_run. */
export type HistoryItem = {
  id: string;
  label: string;
  at: number;
  ok: boolean;
  runs: number;
  ms: number;
  sql: number;
  commit?: string;
  changed?: boolean;
  recorded?: boolean; // false = the app answered but sent no recording (undefined in runs saved before 0.3.8)
  agent?: boolean;
};
export type TokenState = { preview?: string; exp?: number; full?: string }; // exp: ms since 1970; full only after "Show"
export type HappyStep = { label: string; body: string; path?: string; needs?: string; ok?: boolean; summary?: string };
/** The agent's saved test: its Happy paths list and the requests it really sent. */
export type TestPlan = { steps: HappyStep[]; runs: TestRequest[]; savedAt: number; fresh?: boolean };
export type RecState = 'checking' | 'on' | 'off' | 'down';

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
  timeline?: Step[];
};

export type ToWebview =
  | { type: 'graph:blank' }
  | { type: 'graph:init'; node: MethodNode; canRequest?: boolean; keepRun?: boolean }
  | { type: 'graph:load'; flow: SavedFlow; note?: string; view?: 'code' | 'request'; canCode?: boolean; keepRun?: boolean } // note: e.g. before/after summary
  | { type: 'graph:add'; nodes: MethodNode[]; edges: CallEdge[] }
  | { type: 'breakpoints:update'; breakpoints: { uri: string; line: number }[] }
  | { type: 'debug:stack'; threads: ThreadStack[] } // first = focused thread
  | { type: 'debug:clear' }
  | { type: 'graph:refresh'; moved: { from: string; node: MethodNode }[] } // code changed on disk
  | { type: 'config'; ai: boolean; hide?: string[]; attach?: boolean } // hide: extra "Hide noise" patterns; attach: .NET apps started in the editor are recorded
  | { type: 'run:target'; request: TestRequest } // fills the Run bar
  | ({ type: 'run:result' } & RunResult)
  | ({ type: 'token:state' } & TokenState)
  | { type: 'endpoints'; list: { label: string; description: string; recent: boolean }[] } // for the endpoint search box
  | { type: 'history'; list: HistoryItem[] }
  | { type: 'paths'; steps: HappyStep[]; rerun?: number; quiet?: boolean } // rerun: requests in the saved test plan
  | { type: 'rec'; state: RecState; url: string };

export type ToExtension =
  | { type: 'ready' }
  | { type: 'node:expand'; id: string }
  | { type: 'node:open'; id: string }
  | { type: 'breakpoint:toggle'; uri: string; line: number }
  | { type: 'flow:save'; flow: SavedFlow }
  | { type: 'flow:mermaid'; flow: SavedFlow }
  | { type: 'flow:png'; dataUrl: string }
  | { type: 'flow:ai'; mode: 'explain' | 'ask'; flow: SavedFlow }
  | { type: 'request:run'; request: TestRequest }
  | { type: 'view:map'; view: 'code' | 'request' }
  | { type: 'view:browser' }
  | { type: 'endpoints:list' }
  | { type: 'endpoint:open'; label: string } // picked in the search box: its flow + Run bar
  | { type: 'history:list' }
  | { type: 'history:open'; id: string }
  | { type: 'history:compare'; ids: [string, string] }
  | { type: 'token:set'; token: string } // "" = clear
  | { type: 'paths:scan' }
  | { type: 'paths:run'; label: string }
  | { type: 'paths:ask' }
  | { type: 'paths:open' }
  | { type: 'plan:rerun' }
  | { type: 'rec:check' }
  | { type: 'token:reveal' }
  | { type: 'copy'; text: string }
  | { type: 'setup:copy' }
  | { type: 'terminal:new' };
