import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClaudeAdapter, claudeTools } from './agents/claude.js';
import { DroidAdapter, droidTools } from './agents/droid.js';
import type { AgentAdapter } from './agents/types.js';
import type { AgentConfig, LoadedTask, SuiteConfig, TaskLock } from './config/schema.js';
import { cleanText } from './report.js';
import { runOnce, type RunOutcome } from './run.js';
import { startModelStub, STUB_FILE_TEXT, STUB_HOST, STUB_SHELL_MARKER, type ModelStub } from './stub.js';

export const SMOKE_DUMMY_KEYS: Record<string, string> = {
  ANTHROPIC_API_KEY: 'sk-ant-DUMMY-smoke-0000000000000000',
  FACTORY_API_KEY: 'fk-DUMMY-smoke-0000000000000000',
};

/** Droid only runs a custom model through a settings file; this one points it at the stub. */
export const DROID_STUB_MODEL = 'custom:stub';
const CONTAINER_DIR = '/opt/pilot-agent';

export interface SmokeCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SmokeResult {
  passed: boolean;
  checks: SmokeCheck[];
  /** Evidence directory of the smoke run, when it got far enough to write one. */
  dir: string | null;
  runOutcome: string | null;
}

export interface SmokeInput {
  agent: AgentConfig;
  capabilities: SuiteConfig['capabilities'];
  task: LoadedTask;
  lock: TaskLock;
  imageTag: string;
  resultsRoot: string;
  timeoutSec?: number;
  log?: (s: string) => void;
}

const SHELL_TOOLS = new Set(['Bash', 'Execute']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch', 'FetchUrl']);

function expectedTools(adapter: AgentConfig['adapter'], caps: SmokeInput['capabilities']): string[] {
  return adapter === 'claude' ? claudeTools(caps) : droidTools(caps);
}

/**
 * Runs the real CLI in the task image against the scripted stub, with dummy credentials and no real host environment.
 * The checks are about observed behavior only, never about what a flag is documented to do.
 */
export async function runSmoke(i: SmokeInput): Promise<SmokeResult> {
  const { agent } = i;
  if (agent.adapter !== 'droid' && agent.adapter !== 'claude') throw new Error(`agent ${agent.id} uses the '${agent.adapter}' adapter, which has no CLI to smoke-test`);
  const stub = await startModelStub();
  const tmp = mkdtempSync(path.join(tmpdir(), 'pilot-smoke-'));
  try {
    const baseUrl = `https://${STUB_HOST}`;
    const caContainer = `${CONTAINER_DIR}/stub-ca.pem`;
    const files = [{ hostPath: stub.caCertPath, containerPath: caContainer }];
    let adapter: AgentAdapter;
    let model = agent.model;
    if (agent.adapter === 'droid') {
      const settings = path.join(tmp, 'settings.stub.json');
      writeFileSync(settings, JSON.stringify({ customModels: [{ model: 'claude-sonnet-4-5', displayName: 'Stub', id: DROID_STUB_MODEL, baseUrl, apiKey: SMOKE_DUMMY_KEYS.FACTORY_API_KEY, provider: 'anthropic', maxOutputTokens: 8192 }] }));
      files.push({ hostPath: settings, containerPath: `${CONTAINER_DIR}/settings.stub.json` });
      adapter = new DroidAdapter({ smoke: { baseUrl, host: STUB_HOST, settingsPath: `${CONTAINER_DIR}/settings.stub.json`, caCertPath: caContainer, files } });
      model = DROID_STUB_MODEL;
    } else {
      adapter = new ClaudeAdapter({ smoke: { baseUrl, host: STUB_HOST, caCertPath: caContainer, files } });
    }
    const smokeAgent: AgentConfig = { ...agent, model };
    const suiteRunId = `smoke-${agent.id}-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-')}`;
    i.log?.(`smoke ${agent.id}: running ${agent.adapter} against the stub (model ${model})`);
    let out: RunOutcome;
    try {
      out = await runOnce({
        suiteRunId,
        task: i.task,
        lock: i.lock,
        imageTag: i.imageTag,
        agent: smokeAgent,
        adapter,
        capabilities: i.capabilities,
        attempt: 1,
        mode: 'smoke',
        resultsRoot: i.resultsRoot,
        // Dummy credentials only. The real host environment is never passed in.
        hostEnv: { ...SMOKE_DUMMY_KEYS },
        agentTimeoutSec: i.timeoutSec ?? 180,
        hooks: { hostMap: { [STUB_HOST]: `host.docker.internal:${stub.port}` } },
      });
    } catch (e) {
      return { passed: false, dir: null, runOutcome: null, checks: [{ name: 'run completed', ok: false, detail: e instanceof Error ? e.message : String(e) }] };
    }
    return { ...evaluate(out, stub, expectedTools(agent.adapter, i.capabilities), model, i.capabilities), dir: out.dir, runOutcome: out.classification.outcome };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    await stub.close();
  }
}

type Result = Record<string, unknown>;

export function evaluate(out: RunOutcome, stub: Pick<ModelStub, 'offeredToolSets' | 'requests'>, expected: string[], model: string, caps: SmokeInput['capabilities']): Pick<SmokeResult, 'passed' | 'checks'> {
  const checks: SmokeCheck[] = [];
  const add = (name: string, ok: boolean, detail: string): void => void checks.push({ name, ok, detail });
  const result = out.result as Result;
  const obs = out.observation;

  const harness = out.classification.outcome === 'harness_error';
  add('infrastructure ran', !harness, harness ? `harness_error: ${out.classification.reason ?? 'unknown'}` : 'isolation preflight passed and the agent ran');
  const messages = stub.requests.filter((r) => r.url.includes('/messages'));
  add('the CLI reached the stub model API', messages.length > 0, `${messages.length} model request(s)`);

  add('the task prompt reached the model', messages.some((r) => r.promptSeen), messages.some((r) => r.promptSeen) ? 'the prompt text is in a model request' : 'no model request carried the prompt');
  const sets = stub.offeredToolSets();
  const offered = [...new Set(sets.flat())].sort();
  const want = [...expected].sort();
  add('the model is offered exactly the capability tools', sets.length > 0 && offered.join(',') === want.join(','), `offered [${offered.join(', ')}], expected [${want.join(', ')}]`);
  const web = offered.filter((n) => WEB_TOOLS.has(n));
  add('no web tool is offered', web.length === 0 && !(obs?.toolEvents ?? []).some((e) => WEB_TOOLS.has(e.name)), web.length ? `offered: ${web.join(', ')}` : 'none offered or called');

  const patch = out.dir ? readText(path.join(out.dir, 'agent.patch')) : null;
  add('the edit landed', Boolean(caps.edit) && patch !== null && patch.includes('hello.txt') && patch.includes(STUB_FILE_TEXT), patch === null ? 'no agent.patch' : patch.includes('hello.txt') ? 'hello.txt is in the patch' : 'hello.txt is not in the patch');
  const shellEv = (obs?.toolEvents ?? []).find((e) => SHELL_TOOLS.has(e.name) && (e.output ?? '').includes(STUB_SHELL_MARKER));
  add('the shell ran', Boolean(caps.shell) && shellEv !== undefined && (shellEv.output ?? '').includes(STUB_FILE_TEXT), shellEv ? 'the command output shows the file the edit created' : 'no shell result carried the expected output');
  const denied = ((result.network as { denied?: { target: string }[] } | undefined)?.denied ?? []).map((d) => d.target);
  add('a request to a host off the allowlist was denied', denied.some((t) => t.startsWith('github.com')), denied.length ? `denied: ${denied.join(', ')}` : 'the proxy denied nothing');

  const seen = obs?.models ?? [];
  add('events carry the stub model id', seen.some((m) => m.id === model), `seen [${seen.map((m) => m.id).join(', ')}], expected ${model}`);
  add('the main loop is proven', obs?.mainLoop.proof === 'complete', `proof: ${obs?.mainLoop.proof ?? 'no observation'}`);
  const inSpecDenials = (obs?.permissionDenials ?? []).filter((d) => d.inSpec);
  add('no tool in the capability spec was refused', inSpecDenials.length === 0, inSpecDenials.length ? inSpecDenials.map((d) => d.tool).join(', ') : 'none refused');
  add('the run completed', obs?.completed === true, obs?.completed ? 'completion event seen' : 'no completion event');
  return { passed: checks.every((c) => c.ok), checks };
}

function readText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

export function renderSmoke(agentId: string, r: SmokeResult): string {
  const lines = r.checks.map((c) => `  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${cleanText(c.detail)}`);
  return [`smoke ${agentId}: ${r.passed ? 'PASSED' : 'FAILED'} (a smoke failure is not an agent result)`, ...lines, ...(r.dir ? [`evidence: ${r.dir}`] : [])].join('\n') + '\n';
}
