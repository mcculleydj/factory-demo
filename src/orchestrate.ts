import path from 'node:path';
import type { AgentAdapter } from './agents/types.js';
import { checkCutoff } from './ticket-lint.js';
import type { AgentConfig, LoadedTask, SuiteConfig } from './config/schema.js';
import { assertResultsIgnored, EvidenceWriter } from './evidence.js';
import { SecretRegistry } from './redact.js';
import { writeReport, type SuiteMeta, type TaskMeta } from './report.js';
import { runOnce, type RunRequest } from './run.js';
import { DAY_MS, smokeConfigHash, smokeKey, SmokeCache } from './smoke-cache.js';
import { readLock } from './validate.js';

export class SmokeRequiredError extends Error {
  constructor(readonly missing: string[], maxAgeDays = 7) {
    super(`refusing to start: no fresh smoke pass for ${missing.join(', ')} (a pass expires after ${maxAgeDays} day(s)). Run \`pilot smoke <agent>\` first.`);
  }
}

export interface SuiteRunInput {
  suite: SuiteConfig;
  tasks: LoadedTask[];
  resultsRoot: string;
  hostEnv: NodeJS.ProcessEnv;
  adapterFor: (agent: AgentConfig) => AgentAdapter;
  cliVersionFor: (agent: AgentConfig) => Promise<string>;
  runner?: typeof runOnce;
  /** Injected in tests to age smoke passes. */
  now?: () => number;
  repeats?: number;
  /** Run only this agent from the suite. */
  agentId?: string;
  suiteRunId?: string;
  log?: (s: string) => void;
}

export interface SuiteRunResult {
  suiteRunId: string;
  suiteDir: string;
  meta: SuiteMeta;
  summary: string;
  attempted: number;
}

export function newSuiteRunId(now: Date = new Date()): string {
  const p = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
  return `${p}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Every task x agent x attempt, in order. Ineligible tasks are recorded in the report and not run. */
export async function runSuite(i: SuiteRunInput): Promise<SuiteRunResult> {
  const log = i.log ?? (() => undefined);
  const repeats = i.repeats ?? i.suite.repeats;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 100) throw new Error(`repeats must be an integer from 1 to 100, got ${String(repeats)}`);
  const runner = i.runner ?? runOnce;

  let agents = i.suite.agents;
  if (i.agentId !== undefined) {
    agents = agents.filter((a) => a.id === i.agentId);
    if (agents.length === 0) throw new Error(`no agent '${i.agentId}' in the suite; the suite has ${i.suite.agents.map((a) => a.id).join(', ')}`);
  }

  const adapters = new Map(agents.map((a) => [a.id, i.adapterFor(a)]));

  // The fake agent has no CLI to smoke-test. Every real adapter needs a pass for this CLI version and config.
  const cache = SmokeCache.load(i.resultsRoot, { maxAgeMs: i.suite.smokeMaxAgeDays * DAY_MS, now: i.now });
  const stale: string[] = [];
  for (const a of agents) {
    if (a.adapter === 'fake') continue;
    const key = smokeKey(a.adapter, await i.cliVersionFor(a), smokeConfigHash(a, i.suite.capabilities, i.suite.projectContextFiles));
    if (!cache.isFresh(key)) stale.push(a.id);
  }
  if (stale.length > 0) throw new SmokeRequiredError(stale, i.suite.smokeMaxAgeDays);

  await assertResultsIgnored(i.resultsRoot);
  const suiteRunId = i.suiteRunId ?? newSuiteRunId();
  const suiteDir = path.join(path.resolve(i.resultsRoot), suiteRunId);

  const taskMeta: TaskMeta[] = [];
  const runnable: { task: LoadedTask; lock: NonNullable<ReturnType<typeof readLock>> }[] = [];
  for (const t of i.tasks) {
    const problems = checkCutoff(t.config, agents);
    const lock = readLock(t.lockPath);
    if (!lock) problems.push('no valid task.lock.json; run validate first');
    else if (lock.taskHash !== t.hash) problems.push('task.lock.json does not match the task config; run validate again');
    taskMeta.push({ id: t.config.id, eligible: problems.length === 0, problems, f2p: lock?.f2p ?? [], p2p: lock?.p2p ?? [] });
    if (problems.length === 0 && lock) runnable.push({ task: t, lock });
  }
  const meta: SuiteMeta = { suiteRunId, repeats, agents: agents.map((a) => ({ id: a.id, adapter: a.adapter, model: a.model })), tasks: taskMeta };
  new EvidenceWriter(suiteDir, new SecretRegistry()).writeJson('index.json', { schema: 1, meta, runs: [], unreadable: [] });

  let attempted = 0;
  // Attempts alternate between agents (A1, B1, A2, B2, ...) so drift in host or API load hits every agent alike.
  for (const { task, lock } of runnable)
    for (let attempt = 1; attempt <= repeats; attempt++)
      for (const agent of agents) {
        log(`run ${task.config.id} / ${agent.id} attempt ${attempt}/${repeats}`);
        const req: RunRequest = {
          suiteRunId,
          task,
          lock,
          imageTag: lock.imageTag,
          agent,
          adapter: adapters.get(agent.id)!,
          capabilities: i.suite.capabilities,
          attempt,
          mode: 'real',
          resultsRoot: i.resultsRoot,
          hostEnv: i.hostEnv,
          agentTimeoutSec: i.suite.agentTimeoutSec,
        };
        const out = await runner(req);
        attempted++;
        log(`  -> ${out.classification.outcome}${out.classification.reason ? ` (${out.classification.reason})` : ''}`);
      }

  const summary = writeReport(suiteDir, meta);
  return { suiteRunId, suiteDir, meta, summary, attempted };
}
