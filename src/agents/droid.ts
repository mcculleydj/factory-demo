import { attributeUsage, proveMainLoop, type ExitInfo } from './proof.js';
import type { AgentAdapter, Capabilities, CommandSpec, ModelUsage, Observation, PermissionDenial, RejectedToolCall, ToolEvent } from './types.js';

export const DROID_HOST = 'api.factory.ai';
/**
 * Droid sends its inference requests to prem.factory.ai: in a real run the proxy denied this host right after the
 * api.factory.ai tunnels, the CLI then reported network_error / model_provider_unreachable with zero tokens.
 */
export const DROID_INFERENCE_HOST = 'prem.factory.ai';
/** Droid's error result for a call whose arguments it could not use: "Tool call rejected, nothing was run: ...". */
const REJECTED_ARGS = /^\s*(Error:\s*)?Tool call rejected, nothing was run/i;
const NO_RESPONSE_REASONS = new Set(['model_provider_unreachable', 'auth_error']);

/** Droid tool names granted per capability. Droid's init event lists every registered tool, so the offered set is pinned with --only-tools. */
const TOOLS_BY_CAPABILITY: Record<'read' | 'edit' | 'shell', string[]> = {
  read: ['Read', 'Glob', 'Grep', 'LS'],
  edit: ['Create', 'Edit'],
  shell: ['Execute'],
};

export function droidTools(c: Pick<Capabilities, 'read' | 'edit' | 'shell'>): string[] {
  return (['read', 'edit', 'shell'] as const).flatMap((k) => (c[k] ? TOOLS_BY_CAPABILITY[k] : []));
}

export interface DroidSmokeOptions {
  /** Stub model API reachable from the container. Smoke mode only. */
  baseUrl: string;
  /** Host name the proxy must allow for the stub. */
  host: string;
  /** Container path of a --settings file that defines the custom stub model. */
  settingsPath: string;
  /** Container path of the certificate the stub's TLS endpoint presents, trusted for this run only. */
  caCertPath?: string;
  files?: CommandSpec['files'];
}

interface DroidUsageEntry {
  input_tokens?: number;
  output_tokens?: number;
  factory_credits?: number;
  model_calls?: number;
}

export class DroidAdapter implements AgentAdapter {
  readonly id = 'droid';
  constructor(private readonly opts: { smoke?: DroidSmokeOptions; inSpecTools?: string[] } = {}) {}

  buildCommand(i: Parameters<AgentAdapter['buildCommand']>[0]): CommandSpec {
    const tools = droidTools(i.capabilities);
    const argv = [
      'droid', 'exec',
      '-m', i.model,
      ...(i.effort ? ['-r', i.effort] : []),
      '--skip-permissions-unsafe',
      '--only-tools', tools.join(','),
      '--require-folder-trust',
      '--no-telemetry', '--no-cloud-sync',
      '-o', 'stream-json',
      '--cwd', '/work',
    ];
    if (i.mode === 'smoke') {
      const s = this.opts.smoke;
      if (!s) throw new Error('droid smoke mode needs smoke options (stub base URL and settings file)');
      argv.push('--settings', s.settingsPath);
    }
    argv.push(...i.extraArgs, '-f', i.promptPath);
    if (i.mode === 'smoke') {
      const s = this.opts.smoke!;
      return { argv, env: { FACTORY_API_BASE_URL: s.baseUrl, ...(s.caCertPath ? { NODE_EXTRA_CA_CERTS: s.caCertPath } : {}) }, secretEnv: ['FACTORY_API_KEY'], allowedHosts: [s.host], files: s.files ?? [] };
    }
    return { argv, env: {}, secretEnv: ['FACTORY_API_KEY'], allowedHosts: [DROID_HOST, DROID_INFERENCE_HOST], files: [] };
  }

  parseEvents(stdout: string, _stderr: string, exit?: ExitInfo): Observation {
    const lines = stdout.split('\n');
    const events: Record<string, unknown>[] = [];
    let truncated = false;
    lines.forEach((line, idx) => {
      if (!line.trim()) return;
      try {
        const v = JSON.parse(line) as unknown;
        if (v && typeof v === 'object' && !Array.isArray(v)) events.push(v as Record<string, unknown>);
      } catch {
        if (idx === lines.length - 1) truncated = true;
      }
    });

    let initModel: string | null = null;
    let usageById: Record<string, DroidUsageEntry> | null = null;
    let refused: Record<string, number> = {};
    let completed = false;
    let claim: string | null = null;
    let noModelResponse: { cause: string } | undefined;
    const toolEvents: ToolEvent[] = [];
    const byCallId = new Map<string, ToolEvent>();
    const inSpec = new Set(this.opts.inSpecTools ?? droidTools({ read: true, edit: true, shell: true }));
    const denials: PermissionDenial[] = [];

    for (const e of events) {
      switch (e.type) {
        case 'system':
          if (e.subtype === 'init' && typeof e.model === 'string') initModel = e.model;
          break;
        case 'tool_call': {
          const ev: ToolEvent = { name: String(e.toolName ?? e.toolId ?? ''), input: e.parameters };
          toolEvents.push(ev);
          if (typeof e.id === 'string') byCallId.set(e.id, ev);
          break;
        }
        case 'tool_result': {
          const ev = typeof e.id === 'string' ? byCallId.get(e.id) : undefined;
          const isError = e.isError === true;
          const out = typeof e.value === 'string' ? e.value : errorMessage(e.error);
          if (ev) { ev.isError = isError; if (out !== undefined) ev.output = out; }
          else toolEvents.push({ name: String(e.toolId ?? ''), isError, output: out });
          break;
        }
        case 'error': {
          const reason = typeof e.completion_reason === 'string' ? e.completion_reason : typeof e.error_code === 'string' ? e.error_code : null;
          if (reason && (NO_RESPONSE_REASONS.has(reason) || e.error_code === 'network_error' || e.error_code === 'auth_error') && usedNoTokens(e)) {
            const code = typeof e.error_code === 'string' ? e.error_code : null;
            noModelResponse = { cause: reason + (code && code !== reason ? ` (${code})` : '') };
          }
          break;
        }
        case 'completion': {
          completed = true;
          claim = typeof e.finalText === 'string' ? e.finalText : null;
          const u = e.usage as { by_model?: unknown } | undefined;
          if (u && u.by_model && typeof u.by_model === 'object') usageById = u.by_model as Record<string, DroidUsageEntry>;
          const counts = e.tool_call_counts;
          if (counts && typeof counts === 'object') {
            refused = {};
            for (const [tool, c] of Object.entries(counts as Record<string, { refused?: number }>)) {
              if (c && typeof c.refused === 'number' && c.refused > 0) refused[tool] = c.refused;
            }
          }
          break;
        }
      }
    }
    // The summary counts a rejected-arguments call as "refused" exactly like a denial. Only the tool_result tells them apart.
    // Each matching error result is taken out of that tool's refused count; whatever is left stays a denial, so a
    // count the events cannot account for (truncated stream, other error text) is still treated as a denial.
    const rejectedToolCalls: RejectedToolCall[] = toolEvents
      .filter((ev) => ev.isError === true && REJECTED_ARGS.test(ev.output ?? ''))
      .map((ev) => ({ tool: ev.name, message: (ev.output ?? '').split('\n')[0]!.slice(0, 300) }));
    const rejectedByTool: Record<string, number> = {};
    for (const r of rejectedToolCalls) rejectedByTool[r.tool] = (rejectedByTool[r.tool] ?? 0) + 1;
    for (const [tool, n] of Object.entries(refused)) {
      const denied = n - Math.min(n, rejectedByTool[tool] ?? 0);
      for (let k = 0; k < denied; k++) denials.push({ tool, inSpec: inSpec.has(tool) });
    }

    const usageIds = usageById ? Object.keys(usageById) : null;
    const { models: main, proof } = proveMainLoop({ initModel, mainTurnModels: [], usageModels: usageIds, completed, exit });
    const models: ModelUsage[] = attributeUsage(
      Object.entries(usageById ?? {}).map(([id, u]) => ({ id, inputTokens: u?.input_tokens, outputTokens: u?.output_tokens, credits: u?.factory_credits, calls: u?.model_calls })),
      main,
    );
    if (models.length === 0 && initModel) models.push({ id: initModel, role: 'unknown', inputTokens: null, outputTokens: null, credits: null, calls: null });
    return { models, mainLoop: { models: main, proof }, toolEvents, permissionDenials: denials, rejectedToolCalls, serverToolUse: { webSearch: 0, webFetch: 0 }, completed, ...(noModelResponse && !completed ? { noModelResponse } : {}), claim, truncatedLastLine: truncated };
  }
}

/** Only an error event that carries a usage record with zero tokens and no assistant turns counts as "no model response". */
function usedNoTokens(e: Record<string, unknown>): boolean {
  const u = e.usage;
  if (!u || typeof u !== 'object') return false;
  const { input_tokens: i, output_tokens: o, by_model: b } = u as { input_tokens?: unknown; output_tokens?: unknown; by_model?: unknown };
  if (i !== 0 || o !== 0) return false;
  if (b && typeof b === 'object' && Object.keys(b).length > 0) return false;
  return e.turnAssistantMessageCount === undefined || e.turnAssistantMessageCount === 0;
}

function errorMessage(err: unknown): string | undefined {
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') return (err as { message: string }).message;
  return undefined;
}
