import { attributeUsage, proveMainLoop, type ExitInfo } from './proof.js';
import type { AgentAdapter, Capabilities, CommandSpec, ModelUsage, Observation, PermissionDenial, ToolEvent } from './types.js';

export const CLAUDE_HOST = 'api.anthropic.com';

const TOOLS_BY_CAPABILITY: Record<'read' | 'edit' | 'shell', string[]> = {
  read: ['Read', 'Glob', 'Grep'],
  edit: ['Edit', 'Write'],
  shell: ['Bash'],
};

export function claudeTools(c: Pick<Capabilities, 'read' | 'edit' | 'shell'>): string[] {
  return (['read', 'edit', 'shell'] as const).flatMap((k) => (c[k] ? TOOLS_BY_CAPABILITY[k] : []));
}

export interface ClaudeSmokeOptions {
  /** Stub model API reachable from the container. Smoke mode only. */
  baseUrl: string;
  /** Host name the proxy must allow for the stub. */
  host: string;
  /** Container path of the certificate the stub's TLS endpoint presents, trusted for this run only. */
  caCertPath?: string;
  files?: CommandSpec['files'];
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude';
  constructor(private readonly opts: { smoke?: ClaudeSmokeOptions; inSpecTools?: string[] } = {}) {}

  buildCommand(i: Parameters<AgentAdapter['buildCommand']>[0]): CommandSpec {
    const flags = [
      '-p',
      '--model', i.model,
      ...(i.effort ? ['--effort', i.effort] : []),
      '--output-format', 'stream-json', '--verbose',
      '--dangerously-skip-permissions',
      '--tools', claudeTools(i.capabilities).join(','),
      '--setting-sources', '',
      ...i.extraArgs,
    ];
    // claude -p reads the prompt from stdin; the file path is passed as a positional parameter, never spliced into the script.
    const argv = ['sh', '-c', 'prompt=$1; shift; exec claude "$@" < "$prompt"', 'claude-prompt', i.promptPath, ...flags];
    // Without this claude waits ~100s for api.anthropic.com when the proxy denies its background traffic.
    const env: Record<string, string> = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    if (i.mode === 'smoke') {
      const s = this.opts.smoke;
      if (!s) throw new Error('claude smoke mode needs smoke options (stub base URL)');
      env.ANTHROPIC_BASE_URL = s.baseUrl;
      if (s.caCertPath) env.NODE_EXTRA_CA_CERTS = s.caCertPath;
      return { argv, env, secretEnv: ['ANTHROPIC_API_KEY'], allowedHosts: [s.host], files: s.files ?? [] };
    }
    return { argv, env, secretEnv: ['ANTHROPIC_API_KEY'], allowedHosts: [CLAUDE_HOST], files: [] };
  }

  parseEvents(stdout: string, _stderr: string, exit?: ExitInfo): Observation {
    const lines = stdout.split('\n');
    const events: Json[] = [];
    let truncated = false;
    lines.forEach((line, idx) => {
      if (!line.trim()) return;
      try {
        const v = JSON.parse(line) as unknown;
        if (isObj(v)) events.push(v);
      } catch {
        if (idx === lines.length - 1) truncated = true;
      }
    });

    let initModel: string | null = null;
    const mainTurns: string[] = [];
    const toolEvents: ToolEvent[] = [];
    const byId = new Map<string, ToolEvent>();
    let result: Json | null = null;
    const inSpec = new Set(this.opts.inSpecTools ?? claudeTools({ read: true, edit: true, shell: true }));

    for (const e of events) {
      if (e.type === 'system' && e.subtype === 'init' && typeof e.model === 'string') initModel = e.model;
      else if (e.type === 'assistant' && isObj(e.message)) {
        if (e.parent_tool_use_id === null && typeof e.message.model === 'string') mainTurns.push(e.message.model);
        for (const b of Array.isArray(e.message.content) ? e.message.content : []) {
          if (isObj(b) && b.type === 'tool_use') {
            const ev: ToolEvent = { name: String(b.name ?? ''), input: b.input };
            toolEvents.push(ev);
            if (typeof b.id === 'string') byId.set(b.id, ev);
          }
        }
      } else if (e.type === 'user' && isObj(e.message) && Array.isArray(e.message.content)) {
        for (const b of e.message.content) {
          if (!isObj(b) || b.type !== 'tool_result') continue;
          const ev = typeof b.tool_use_id === 'string' ? byId.get(b.tool_use_id) : undefined;
          const out = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c) => (isObj(c) && typeof c.text === 'string' ? c.text : '')).join('') : undefined;
          if (ev) { ev.isError = b.is_error === true; if (out !== undefined) ev.output = out; }
        }
      } else if (e.type === 'result') result = e;
    }

    const modelUsage = result && isObj(result.modelUsage) ? (result.modelUsage as Record<string, Json>) : null;
    const usageIds = modelUsage ? Object.keys(modelUsage) : null;
    const completed = result !== null;
    const proven = proveMainLoop({ initModel, mainTurnModels: mainTurns, usageModels: usageIds, completed, exit });
    let { proof } = proven;
    // proveMainLoop trusts the labelled turns. If the final usage never mentions a model that ran a main turn, the two records contradict each other.
    if (proof === 'complete' && usageIds && !proven.models.every((m) => usageIds.includes(m))) proof = 'ambiguous';
    const models: ModelUsage[] = attributeUsage(
      Object.entries(modelUsage ?? {}).map(([id, u]) => ({ id, inputTokens: num(u.inputTokens), outputTokens: num(u.outputTokens), costUsd: num(u.costUSD) })),
      proven.models,
    );
    if (models.length === 0 && initModel) models.push({ id: initModel, role: 'unknown', inputTokens: null, outputTokens: null, credits: null, costUsd: null, calls: null });

    const denials: PermissionDenial[] = [];
    for (const d of result && Array.isArray(result.permission_denials) ? result.permission_denials : []) {
      if (isObj(d) && typeof d.tool_name === 'string') denials.push({ tool: d.tool_name, inSpec: inSpec.has(d.tool_name) });
    }
    let noModelResponse: { cause: string } | undefined;
    if (result && result.is_error === true && !denials.length && toolEvents.length === 0 && mainTurns.length === 0) {
      const u = isObj(result.usage) ? result.usage : {};
      const zero = (num(u.input_tokens) ?? 0) === 0 && (num(u.output_tokens) ?? 0) === 0 && (usageIds?.length ?? 0) === 0;
      if (zero) {
        const status = num(result.api_error_status);
        const text = typeof result.result === 'string' ? result.result : '';
        if (status === 401 || status === 403 || /invalid api key|authentication|unauthori[sz]ed|\/login/i.test(text)) noModelResponse = { cause: 'auth_error' };
        else if (status === null && /unable to connect|connection (error|refused)|ECONN|ENOTFOUND|ETIMEDOUT|fetch failed|network/i.test(text)) noModelResponse = { cause: 'model_provider_unreachable' };
      }
    }
    const st = result && isObj((result.usage as Json | undefined)?.server_tool_use) ? ((result.usage as Json).server_tool_use as Json) : {};
    return {
      models,
      mainLoop: { models: proven.models, proof },
      toolEvents,
      permissionDenials: denials,
      serverToolUse: { webSearch: num(st.web_search_requests) ?? 0, webFetch: num(st.web_fetch_requests) ?? 0 },
      completed,
      ...(noModelResponse ? { noModelResponse } : {}),
      claim: result && typeof result.result === 'string' ? result.result : null,
      truncatedLastLine: truncated,
    };
  }
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
