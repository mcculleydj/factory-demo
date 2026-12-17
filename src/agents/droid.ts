import { attributeUsage, proveMainLoop, type ExitInfo } from './proof.js';
import type { AgentAdapter, Capabilities, CommandSpec, ModelUsage, Observation, PermissionDenial, ToolEvent } from './types.js';

export const DROID_HOST = 'api.factory.ai';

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
    return { argv, env: {}, secretEnv: ['FACTORY_API_KEY'], allowedHosts: [DROID_HOST], files: [] };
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
    for (const [tool, n] of Object.entries(refused)) {
      for (let k = 0; k < n; k++) denials.push({ tool, inSpec: inSpec.has(tool) });
    }

    const usageIds = usageById ? Object.keys(usageById) : null;
    const { models: main, proof } = proveMainLoop({ initModel, mainTurnModels: [], usageModels: usageIds, completed, exit });
    const models: ModelUsage[] = attributeUsage(
      Object.entries(usageById ?? {}).map(([id, u]) => ({ id, inputTokens: u?.input_tokens, outputTokens: u?.output_tokens, credits: u?.factory_credits, calls: u?.model_calls })),
      main,
    );
    if (models.length === 0 && initModel) models.push({ id: initModel, role: 'unknown', inputTokens: null, outputTokens: null, credits: null, calls: null });
    return { models, mainLoop: { models: main, proof }, toolEvents, permissionDenials: denials, serverToolUse: { webSearch: 0, webFetch: 0 }, completed, claim, truncatedLastLine: truncated };
  }
}

function errorMessage(err: unknown): string | undefined {
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') return (err as { message: string }).message;
  return undefined;
}
