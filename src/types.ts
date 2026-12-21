export type MethodNode = {
  id: string; // uri#startLine
  name: string;
  detail: string;
  uri: string;
  range: { start: number; end: number }; // 0-based lines
  code: string;
  external: boolean;
  isInterface: boolean;
};

export type CallEdge = {
  from: string;
  to: string;
  callSiteLines: number[];
  viaInterface?: boolean;
};

export type Frame = { id: string; line: number };

export type ToWebview =
  | { type: 'graph:init'; node: MethodNode }
  | { type: 'graph:add'; nodes: MethodNode[]; edges: CallEdge[] }
  | { type: 'breakpoints:update'; breakpoints: { uri: string; line: number }[] }
  | { type: 'debug:stack'; frames: Frame[] }
  | { type: 'debug:clear' };

export type ToExtension =
  | { type: 'ready' }
  | { type: 'node:expand'; id: string }
  | { type: 'node:open'; id: string }
  | { type: 'breakpoint:toggle'; uri: string; line: number };
