#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentAdapter } from './agents/types.js';
import { loadSuite, loadTask, type AgentConfig, type LoadedTask } from './config/schema.js';
import { assertResultsIgnored } from './evidence.js';
import { buildTaskImage } from './image.js';
import { runSuite, SmokeRequiredError } from './orchestrate.js';
import { collectRuns, findLastRun, loadMeta, renderShow, renderTable, writeReport } from './report.js';
import { runOnce } from './run.js';
import { validateTask } from './validate.js';

export interface CliDeps {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  adapterFor: (agent: AgentConfig) => AgentAdapter;
  cliVersionFor: (agent: AgentConfig) => Promise<string>;
  runner: typeof runOnce;
}

class NotWired extends Error {}
const notWired = (what: string): never => {
  throw new NotWired(`${what} is not wired into the CLI yet`);
};

export const defaultDeps = (): CliDeps => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  env: process.env,
  cwd: process.cwd(),
  adapterFor: (a) => notWired(`adapter '${a.adapter}' (agent ${a.id})`),
  cliVersionFor: (a) => notWired(`CLI version lookup for '${a.adapter}'`),
  runner: runOnce,
});

export const USAGE = `usage: pilot <command>
  validate <suite.json>               derive and lock test sets for every task; list eligible and ineligible tasks
  build-image <task.json>             build the task image (the only networked step)
  smoke <agent-id> --suite <suite>    check an agent against the stub model (cached per CLI version and config)
  run <suite.json> [--repeats N] [--out DIR]
  report <suite-run-dir>              rebuild index.json and summary.md from the stored results
  show <run-dir|last> [--out DIR]     drill down into one attempt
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
        parseArgs(rest, ['suite']);
        return notWired('pilot smoke');
      }
      case 'run': {
        const p = parseArgs(rest, ['repeats', 'out']);
        const [suitePath] = need(p, 1, '<suite.json>');
        const { suite, tasks } = loadSuiteAndTasks(suitePath!, deps.cwd);
        const repeats = p.flags.has('repeats') ? Number(p.flags.get('repeats')) : undefined;
        const res = await runSuite({
          suite,
          tasks,
          repeats,
          resultsRoot: path.resolve(deps.cwd, p.flags.get('out') ?? 'results'),
          hostEnv: deps.env,
          adapterFor: deps.adapterFor,
          cliVersionFor: deps.cliVersionFor,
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
    return e instanceof NotWired ? 2 : 1;
  }
}

const entry = process.argv[1];
if (entry && pathToFileURL(realpathSync(entry)).href === import.meta.url) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
