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

export function happyPrompt(steps: HappyStep[]) {
  return [
    'Follow the FlowLens happy-paths skill. Test this backend on localhost only.',
    'Call flowlens_status, then flowlens_list_endpoints, then flowlens_run the login endpoint first. FlowLens keeps the token; never print it.',
    'Create things before reading them. Use Created ids. Ask the user only if a value cannot be guessed (real email, file upload, special role).',
    'Stay on this computer. Do not dump tokens. Do not run shell commands.',
    'After each run, report status, time, and blockers. Then flowlens_get_findings for slow ones.',
    'Endpoints in order:',
    ...steps.map((s) => `- ${s.label}${s.needs ? ` (needs ${s.needs})` : ''}${s.body ? `\n  body: ${s.body}` : ''}`),
  ].join('\n');
}
