#!/usr/bin/env node
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeAdapter } from './agents/claude.js';
import { DroidAdapter } from './agents/droid.js';
import type { AgentAdapter } from './agents/types.js';
import { loadSuite, loadTask, type AgentConfig, type LoadedTask } from './config/schema.js';
import { collectSavedPatches, loadDifferential, renderDifferentialMarkdown, runDifferential } from './differential.js';
import { assertResultsIgnored } from './evidence.js';
import { docker, git, mustOk } from './exec.js';
import { buildTaskImage, computeImageTag, imageId } from './image.js';
import { runSuite, SmokeRequiredError } from './orchestrate.js';
import { collectRuns, findLastRun, loadMeta, renderShow, renderTable, writeReport } from './report.js';
import { runOnce } from './run.js';
import { smokeConfigHash, smokeKey, SmokeCache } from './smoke-cache.js';
import { renderSmoke, runSmoke } from './smoke.js';
import { readLock, validateTask } from './validate.js';

export interface CliDeps {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  adapterFor: (agent: AgentConfig) => AgentAdapter;
  /** Version of the agent CLI inside the given task image: the one a run would actually use. */
  cliVersionFor: (agent: AgentConfig, imageTag: string) => Promise<string>;
  runner: typeof runOnce;
  smoke: typeof runSmoke;
}

export function adapterForAgent(a: AgentConfig): AgentAdapter {
  if (a.adapter === 'droid') return new DroidAdapter();
  if (a.adapter === 'claude') return new ClaudeAdapter();
  throw new Error(`agent ${a.id} uses the '${a.adapter}' adapter, which is a test double and cannot be run from the CLI`);
}

/** Asks the CLI inside the task image, with no network, so it reports what a run would use and cannot reach anything. */
export async function cliVersionInImage(a: AgentConfig, imageTag: string): Promise<string> {
  if (a.adapter !== 'droid' && a.adapter !== 'claude') throw new Error(`agent ${a.id} has no CLI to ask for a version`);
  const r = await docker(['run', '--rm', '--network', 'none', imageTag, a.adapter, '--version']);
  const v = r.stdout.trim().split('\n')[0]?.trim();
  if (r.code !== 0 || !v) throw new Error(`could not read the ${a.adapter} version from image ${imageTag}: ${(r.stderr || r.stdout).trim().slice(0, 300) || 'no output'}. The task image must have the ${a.adapter} CLI installed`);
  return v;
}

export const defaultDeps = (): CliDeps => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  env: process.env,
  cwd: process.cwd(),
  adapterFor: adapterForAgent,
  cliVersionFor: cliVersionInImage,
  runner: runOnce,
  smoke: runSmoke,
});

export const USAGE = `usage: pilot <command>
  validate <suite.json>               derive and lock test sets for every task; list eligible and ineligible tasks
  build-image <task.json>             build the task image (the only networked step)
  smoke <agent-id> --suite <suite>    check an agent against the stub model (cached per CLI version and config)
  run <suite.json> [--repeats N] [--agent ID] [--out DIR]
  report <suite-run-dir>              rebuild index.json and summary.md from the stored results
  show <run-dir|last> [--out DIR]     drill down into one attempt
  differential <task.json> --out DIR [--results DIR]
                                      run the task's differential check on the base code, the reference fix and every saved agent patch (no agent runs)
  canary                              not available before Stage 3
`;

interface Parsed {
  positional: string[];
  flags: Map<string, string>;
}

function parseArgs(args: string[], valueFlags: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      if (!valueFlags.includes(a.slice(2))) throw new Error(`unknown option ${a}`);
      const v = args[++i];
      if (v === undefined) throw new Error(`option ${a} needs a value`);
      flags.set(a.slice(2), v);
    } else positional.push(a);
  }
  return { positional, flags };
}

const need = (p: Parsed, n: number, what: string): string[] => {
  if (p.positional.length !== n) throw new Error(`expected ${what}`);
  return p.positional;
};

function loadSuiteAndTasks(suitePath: string, cwd: string): { suite: ReturnType<typeof loadSuite>['suite']; tasks: LoadedTask[] } {
  const { suite, dir } = loadSuite(path.resolve(cwd, suitePath));
  return { suite, tasks: suite.tasks.map((t) => loadTask(path.resolve(dir, t))) };
}

export async function main(argv: string[], deps: CliDeps = defaultDeps()): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'validate': {
        const [suitePath] = need(parseArgs(rest, []), 1, '<suite.json>');
        const { suite, tasks } = loadSuiteAndTasks(suitePath!, deps.cwd);
        let ineligible = 0;
        for (const t of tasks) {
          const v = await validateTask(t, { agents: suite.agents, log: (s) => deps.err(s + '\n') });
          if (!v.eligible) ineligible++;
          deps.out(`${v.eligible ? 'ELIGIBLE  ' : 'INELIGIBLE'} ${t.config.id}${v.eligible ? ` (F2P ${v.lock?.f2p.length}, P2P ${v.lock?.p2p.length})` : ''}\n`);
          for (const p of v.problems) deps.out(`    - ${p}\n`);
        }
        return ineligible === 0 ? 0 : 1;
      }
      case 'build-image': {
        const [taskPath] = need(parseArgs(rest, []), 1, '<task.json>');
        const t = loadTask(path.resolve(deps.cwd, taskPath!));
        const img = await buildTaskImage(t.config, t.repoPath);
        deps.out(`${img.tag}\n`);
        return 0;
      }
      case 'smoke': {
        const p = parseArgs(rest, ['suite', 'out']);
        const [agentId] = need(p, 1, '<agent-id> --suite <suite.json>');
        const suitePath = p.flags.get('suite');
        if (!suitePath) throw new Error('smoke needs --suite <suite.json>');
        const { suite, tasks } = loadSuiteAndTasks(suitePath, deps.cwd);
        const agent = suite.agents.find((a) => a.id === agentId);
        if (!agent) throw new Error(`no agent '${agentId}' in ${suitePath}; the suite has ${suite.agents.map((a) => a.id).join(', ')}`);
        // The CLI lives in the task image, so the first task's validated image is the one checked.
        const task = tasks[0]!;
        const lock = readLock(task.lockPath);
        if (!lock || lock.taskHash !== task.hash) throw new Error(`task ${task.config.id} has no valid lock; run pilot validate first`);
        if (!(await imageId(lock.imageTag))) throw new Error(`image ${lock.imageTag} is not built; run pilot build-image first`);
        const resultsRoot = path.resolve(deps.cwd, p.flags.get('out') ?? 'results');
        const version = await deps.cliVersionFor(agent, lock.imageTag);
        const res = await deps.smoke({ agent, capabilities: suite.capabilities, task, lock, imageTag: lock.imageTag, resultsRoot, log: (s) => deps.err(s + '\n') });
        const key = smokeKey(agent.adapter, version, smokeConfigHash(agent, suite.capabilities, suite.projectContextFiles));
        SmokeCache.load(resultsRoot).record(key, { passed: res.passed, adapter: agent.adapter, cliVersion: version });
        deps.out(renderSmoke(agent.id, res));
        deps.out(res.passed ? `recorded for ${agent.adapter} ${version}; valid for ${suite.smokeMaxAgeDays} day(s)\n` : 'no pass recorded\n');
        return res.passed ? 0 : 1;
      }
      case 'run': {
        const p = parseArgs(rest, ['repeats', 'agent', 'out']);
        const [suitePath] = need(p, 1, '<suite.json>');
        const { suite, tasks } = loadSuiteAndTasks(suitePath!, deps.cwd);
        const agentId = p.flags.get('agent');
        if (agentId !== undefined && !suite.agents.some((a) => a.id === agentId)) throw new Error(`no agent '${agentId}' in ${suitePath}; the suite has ${suite.agents.map((a) => a.id).join(', ')}`);
        const repeats = p.flags.has('repeats') ? Number(p.flags.get('repeats')) : undefined;
        const firstTag = tasks.map((t) => readLock(t.lockPath)?.imageTag).find((t): t is string => Boolean(t)) ?? (await computeImageTag(tasks[0]!.config, tasks[0]!.repoPath, tasks[0]!.config.baseCommit));
        const res = await runSuite({
          suite,
          tasks,
          repeats,
          agentId,
          resultsRoot: path.resolve(deps.cwd, p.flags.get('out') ?? 'results'),
          hostEnv: deps.env,
          adapterFor: deps.adapterFor,
          cliVersionFor: (a) => deps.cliVersionFor(a, firstTag),
          runner: deps.runner,
          log: (s) => deps.err(s + '\n'),
        });
        deps.out(renderTable(collectRuns(res.suiteDir).runs, res.meta));
        deps.out(`\n${res.attempted} run(s). Summary: ${path.join(res.suiteDir, 'summary.md')}\n`);
        return 0;
      }
      case 'report': {
        const [dir] = need(parseArgs(rest, []), 1, '<suite-run-dir>');
        const abs = path.resolve(deps.cwd, dir!);
        // The report writes files, so the same ignore guard as a run applies to the results root.
        await assertResultsIgnored(path.dirname(abs));
        writeReport(abs, loadMeta(abs));
        deps.out(renderTable(collectRuns(abs).runs, loadMeta(abs)));
        return 0;
      }
      case 'show': {
        const p = parseArgs(rest, ['out']);
        const [target] = need(p, 1, '<run-dir|last>');
        const dir = target === 'last' ? findLastRun(path.resolve(deps.cwd, p.flags.get('out') ?? 'results')) : path.resolve(deps.cwd, target!);
        if (!dir) throw new Error('no runs found');
        deps.out(renderShow(dir));
        return 0;
      }
      case 'differential': {
        const p = parseArgs(rest, ['results', 'out']);
        const [taskPath] = need(p, 1, '<task.json>');
        const outDir = p.flags.get('out');
        if (!outDir) throw new Error('differential needs --out <dir> (outside results/)');
        const t = loadTask(path.resolve(deps.cwd, taskPath!));
        const d = loadDifferential(t);
        if (!d) throw new Error(`task ${t.config.id} declares no differential check (no differential.json next to task.json)`);
        const lock = readLock(t.lockPath);
        if (!lock || lock.taskHash !== t.hash) throw new Error(`task ${t.config.id} has no valid lock; run pilot validate first`);
        if (!(await imageId(lock.imageTag))) throw new Error(`image ${lock.imageTag} is not built; run pilot build-image first`);
        const saved = collectSavedPatches(path.resolve(deps.cwd, p.flags.get('results') ?? 'results'), t.config.id);
        const referencePatch = (await mustOk(git(['diff', '--binary', '--no-renames', lock.baseCommit, lock.fixCommit], { cwd: t.repoPath }), 'reference diff')).stdout;
        const labels: Record<string, string> = { base: 'base code (no change)' };
        const variants = [{ id: 'base', patch: '' }, ...saved.map((s) => ({ id: s.id, patch: s.patch }))];
        for (const s of saved) labels[s.id] = `${s.agent} (${s.id})${s.patch.length === 0 ? ', empty patch' : ''}`;
        const rep = await runDifferential({ task: t, differential: d, imageTag: lock.imageTag, runId: Math.random().toString(36).slice(2, 10), referencePatch, variants });
        mkdirSync(path.resolve(deps.cwd, outDir), { recursive: true });
        writeFileSync(path.resolve(deps.cwd, outDir, `${t.config.id}.differential.json`), JSON.stringify({ ...rep, labels }, null, 2));
        const md = renderDifferentialMarkdown(t.config.id, rep, labels);
        writeFileSync(path.resolve(deps.cwd, outDir, `${t.config.id}.differential.md`), md);
        deps.out(md);
        return 0;
      }
      case 'canary':
        deps.err('pilot canary spends credits and is not available before Stage 3.\n');
        return 2;
      default:
        deps.err(USAGE);
        return cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 2;
    }
  } catch (e) {
    if (e instanceof SmokeRequiredError) {
      deps.err(`${e.message}\n`);
      return 3;
    }
    deps.err(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry && pathToFileURL(realpathSync(entry)).href === import.meta.url) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
