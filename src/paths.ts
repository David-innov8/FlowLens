import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HappyStep } from './types';

export type { HappyStep };

const login = /(^|\/)(auth|login|sign[-_]?in|token|session|register|refresh|connect\/token|identity|account\/login)(\/|\?|$)/i;

export function pathRank(label: string) {
  if (login.test(label)) return 0;
  if (label.startsWith('POST ')) return 1;
  if (label.startsWith('GET ')) return 2;
  if (/^(PUT|PATCH) /.test(label)) return 3;
  if (label.startsWith('DELETE ')) return 4;
  return 5;
}

export function draftPaths(items: { label: string; body: string }[]): HappyStep[] {
  return [...items]
    .sort((a, b) => pathRank(a.label) - pathRank(b.label) || a.label.localeCompare(b.label))
    .map((s) => ({
      ...s,
      needs: /\{[^}]+\}|:\w+/.test(s.label.split(' ')[1] ?? '')
        ? 'id'
        : /^(POST|PUT|PATCH) /.test(s.label) && (!s.body || s.body === '{}')
          ? 'body'
          : undefined,
    }));
}

export const hasGraphMap = (root?: string) => !!root && existsSync(join(root, 'graphify-out', 'graph.json'));

export function codeMapText(graphJson: string, needles: string[]) {
  const nodes = (JSON.parse(graphJson).nodes ?? []) as { label?: string; source_file?: string }[];
  const words = needles.flatMap((n) => n.toLowerCase().split(/[\s/{}.:?]+/).filter((w) => w.length > 2));
  const hit = nodes
    .filter((n) => {
      const t = `${n.label ?? ''} ${n.source_file ?? ''}`.toLowerCase();
      return /controller|request|dto|validat|endpoint|http/.test(t) || words.some((w) => t.includes(w));
    })
    .slice(0, 80);
  return hit.length ? hit.map((n) => `- ${n.label ?? '?'} (${n.source_file ?? 'no file'})`).join('\n') : 'Graph has no matching nodes. Read the endpoint files from flowlens_list_endpoints.';
}

export function parseHappy(raw: unknown, known: string[]): HappyStep[] {
  const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(list)) throw new Error('steps must be a JSON array of { label, body, path, needs }.');
  const ok = new Map(known.map((l) => [l.toLowerCase(), l]));
  return list.slice(0, 1000).flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const r = row as Record<string, unknown>;
    const label = ok.get(String(r.label ?? '').toLowerCase());
    if (!label) return [];
    const body = typeof r.body === 'string' ? r.body : r.body ? JSON.stringify(r.body) : '';
    const path = typeof r.path === 'string' ? r.path : undefined;
    const needs = typeof r.needs === 'string' && r.needs ? r.needs : undefined;
    return [{ label, body, path, needs }];
  });
}

export function happyPrompt(steps: HappyStep[], graph = false, project?: string) {
  return [
    'Follow the FlowLens happy-paths skill. Scan this backend on localhost only and fill the Happy paths list.',
    ...(project ? [`Pass project "${project}" on every FlowLens tool call.`] : []),
    'If flowlens_status says the recording check failed or flowlens_run says it stopped, stop and ask the user before going on.',
    graph
      ? 'This workspace has graphify-out/. Call flowlens_code_map first and use that map, then read the endpoint files.'
      : 'No Graphify map is in this workspace. Read the endpoint files named by flowlens_list_endpoints.',
    'Call flowlens_status, then flowlens_list_endpoints, then flowlens_code_map.',
    'For each endpoint, read the request type and validators. Write a real body. Use Created ids in later paths.',
    'Ask the user only for a real password that already exists, a file upload, a special role, or a one-time code.',
    'Call flowlens_set_happy_paths with JSON steps: [{ "label", "body", "path", "needs" }]. Then flowlens_run login first. FlowLens keeps the token; never print it.',
    'After each run, report status, time, and blockers. Then flowlens_get_findings for slow ones.',
    'Stay on this computer. Do not dump tokens. Do not run shell commands.',
    'Starter endpoints:',
    ...steps.map((s) => `- ${s.label}${s.needs ? ` (needs ${s.needs})` : ''}${s.body ? `\n  body: ${s.body}` : ''}`),
  ].join('\n');
}
