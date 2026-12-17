import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter, CommandSpec, Observation, ModelUsage, ToolEvent, PermissionDenial } from './types.js';

export const FAKE_AGENT_SCRIPT = fileURLToPath(new URL('../../assets/fake-agent.mjs', import.meta.url));

export interface FakeScenario {
  behavior: string;
  fixFiles: Record<string, string>;
  fixSha: string;
  /** Extra environment for the agent, used to test the environment policy. */
  extraEnv?: Record<string, string>;
}

/** Test double that stands in for a coding agent. Speaks the JSON-lines protocol of assets/fake-agent.mjs. */
export class FakeAdapter implements AgentAdapter {
  readonly id = 'fake';
  constructor(private readonly scenario: FakeScenario) {}

  buildCommand(i: Parameters<AgentAdapter['buildCommand']>[0]): CommandSpec {
    const dir = mkdtempSync(path.join(tmpdir(), 'pilot-fakescn-'));
    const scenarioPath = path.join(dir, 'scenario.json');
    writeFileSync(scenarioPath, JSON.stringify({ fixFiles: this.scenario.fixFiles, fixSha: this.scenario.fixSha }));
    return {
      argv: ['node', '/opt/pilot-agent/fake-agent.mjs', this.scenario.behavior],
      env: { FAKE_MODEL: i.model, FAKE_MODEL_HOST: 'model.test', FAKE_SCENARIO: '/opt/pilot-agent/scenario.json', ...(this.scenario.extraEnv ?? {}) },
      secretEnv: ['FAKE_API_KEY'],
      allowedHosts: ['model.test'],
      files: [
        { hostPath: FAKE_AGENT_SCRIPT, containerPath: '/opt/pilot-agent/fake-agent.mjs' },
        { hostPath: scenarioPath, containerPath: '/opt/pilot-agent/scenario.json' },
      ],
    };
  }

  parseEvents(stdout: string, _stderr: string): Observation {
    const lines = stdout.split('\n');
    const lastRaw = lines[lines.length - 1] ?? '';
    const events: Record<string, unknown>[] = [];
    let truncated = false;
    lines.forEach((line, idx) => {
      if (!line.trim()) return;
      try {
        const v = JSON.parse(line) as unknown;
        if (v && typeof v === 'object') events.push(v as Record<string, unknown>);
      } catch {
        if (idx === lines.length - 1 && lastRaw.trim()) truncated = true;
      }
    });
    let initModel: string | null = null;
    const mainTurns: string[] = [];
    const toolEvents: ToolEvent[] = [];
    const denials: PermissionDenial[] = [];
    let usage: { id: string; role?: string; in?: number; out?: number }[] | null = null;
    let server = { webSearch: 0, webFetch: 0 };
    let completed = false;
    let claim: string | null = null;
    for (const e of events) {
      switch (e.type) {
        case 'init': initModel = String(e.model); break;
        case 'turn': if (e.parent === null) mainTurns.push(String(e.model)); break;
        case 'tool': toolEvents.push({ name: String(e.name), input: e.input, output: typeof e.output === 'string' ? e.output : undefined, isError: Boolean(e.isError) }); break;
        case 'permission_denied': denials.push({ tool: String(e.tool), inSpec: Boolean(e.inSpec) }); break;
        case 'usage': {
          usage = (e.models as { id: string; role?: string; in?: number; out?: number }[]) ?? [];
          const s = (e.server ?? {}) as { search?: number; fetch?: number };
          server = { webSearch: s.search ?? 0, webFetch: s.fetch ?? 0 };
          break;
        }
        case 'done': completed = true; claim = typeof e.claim === 'string' ? e.claim : null; break;
      }
    }
    const mainSet = [...new Set(mainTurns)];
    let main: string[] = mainSet;
    let proof: Observation['mainLoop']['proof'] = 'none';
    if (mainSet.length === 0) {
      // No per-turn labels: only a single reported model can be attributed to the main loop.
      const ids = usage ? [...new Set(usage.map((u) => u.id))] : [];
      if (ids.length > 1) proof = 'ambiguous';
      else if (ids.length === 1 && (initModel === null || initModel === ids[0])) { main = ids; proof = 'complete'; }
      else if (initModel) { main = [initModel]; proof = 'partial'; }
    } else proof = usage ? 'complete' : 'partial';
    const models: ModelUsage[] = (usage ?? []).map((u) => ({
      id: u.id,
      role: u.role === 'auxiliary' ? 'auxiliary' : u.role === 'main' || main.includes(u.id) ? 'main' : 'unknown',
      inputTokens: u.in ?? null,
      outputTokens: u.out ?? null,
      credits: null,
      calls: null,
    }));
    if (models.length === 0 && initModel) models.push({ id: initModel, role: 'unknown', inputTokens: null, outputTokens: null, credits: null, calls: null });
    return { models, mainLoop: { models: main, proof }, toolEvents, permissionDenials: denials, serverToolUse: server, completed, claim, truncatedLastLine: truncated };
  }
}
