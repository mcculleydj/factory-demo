import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sha256, stableStringify } from '../util.js';

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO date');

export const DEFAULT_DEPENDENCY_FILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'Pipfile.lock',
  'requirements*.txt',
];

export const TestsConfig = z.object({
  /** Test files as they exist at the base commit (globs). Regression set comes from these. */
  baseFiles: z.array(z.string()).min(1),
  /** Test files whose fix-commit versions define the target set (globs). */
  targetFiles: z.array(z.string()).min(1),
  /**
   * Command run in /work once per test file. {file} is the shell-quoted file path and {result} the
   * result file path (junit / generic-json formats). Per-file runs are what let results be attributed to files.
   */
  command: z
    .string()
    .min(1)
    .refine((c) => !c.includes('{files}'), '{files} is not supported: the command runs once per file, use {file}'),
  format: z.enum(['junit', 'generic-json', 'exit-code']),
  timeoutSec: z.number().int().positive().default(300),
});

export const TaskConfig = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]+$/),
  repo: z.string().min(1),
  baseCommit: z.string().min(7),
  fixCommit: z.string().min(7),
  fixMergedAt: isoDate,
  ticket: z.string().min(1),
  image: z.object({
    base: z.string().min(1),
    setup: z.string().default('true'),
    user: z.string().default('node'),
    /** Gitignored in the workspace so setup output never shows up in diffs. */
    ignore: z.array(z.string()).default(['node_modules/']),
    dependencyFiles: z.array(z.string()).default(DEFAULT_DEPENDENCY_FILES),
  }),
  tests: TestsConfig,
  protectedPaths: z.array(z.string()).default([]),
  timeoutSec: z.number().int().positive().default(1800),
  maxPatchBytes: z.number().int().positive().default(5 * 1024 * 1024),
  humanBaseline: z.object({ cycleTimeHours: z.number().positive().optional(), note: z.string().optional() }).optional(),
});
export type TaskConfig = z.infer<typeof TaskConfig>;

export const AgentConfig = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]+$/),
  adapter: z.enum(['droid', 'claude', 'fake']),
  model: z.string().min(1),
  effort: z.string().optional(),
  trainingCutoff: isoDate,
  args: z.array(z.string()).default([]),
});
export type AgentConfig = z.infer<typeof AgentConfig>;

export const CapabilitiesConfig = z
  .object({
    read: z.boolean().default(true),
    edit: z.boolean().default(true),
    shell: z.boolean().default(true),
    web: z.literal(false).default(false),
    mcp: z.literal(false).default(false),
    subagents: z.literal(false).default(false),
  })
  .default({});

export const SuiteConfig = z.object({
  agents: z.array(AgentConfig).min(1),
  tasks: z.array(z.string()).min(1),
  capabilities: CapabilitiesConfig,
  repeats: z.number().int().positive().default(1),
  projectContextFiles: z.enum(['off', 'on']).default('off'),
  agentTimeoutSec: z.number().int().positive().optional(),
});
export type SuiteConfig = z.infer<typeof SuiteConfig>;

export interface LoadedTask {
  config: TaskConfig;
  configPath: string;
  dir: string;
  ticketPath: string;
  ticketText: string;
  repoPath: string;
  lockPath: string;
  hash: string;
}

export function loadTask(configPath: string): LoadedTask {
  const abs = path.resolve(configPath);
  const dir = path.dirname(abs);
  const parsed = TaskConfig.safeParse(JSON.parse(readFileSync(abs, 'utf8')));
  if (!parsed.success) throw new Error(`Invalid task config ${abs}: ${parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')}`);
  const config = parsed.data;
  const ticketPath = path.resolve(dir, config.ticket);
  const ticketText = readFileSync(ticketPath, 'utf8');
  const repoPath = /^[a-z]+:\/\//.test(config.repo) ? config.repo : path.resolve(dir, config.repo);
  const lockPath = abs.replace(/\.json$/, '') + '.lock.json';
  return { config, configPath: abs, dir, ticketPath, ticketText, repoPath, lockPath, hash: taskHash(config, ticketText) };
}

/** Hash of everything that decides what the task means. The lock file records it. */
export function taskHash(config: TaskConfig, ticketText: string): string {
  return sha256(stableStringify({ config, ticket: ticketText }));
}

export function loadSuite(configPath: string): { suite: SuiteConfig; dir: string } {
  const abs = path.resolve(configPath);
  const parsed = SuiteConfig.safeParse(JSON.parse(readFileSync(abs, 'utf8')));
  if (!parsed.success) throw new Error(`Invalid suite config ${abs}: ${parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')}`);
  return { suite: parsed.data, dir: path.dirname(abs) };
}

export const TaskLock = z.object({
  schema: z.literal(1),
  taskId: z.string(),
  taskHash: z.string(),
  baseCommit: z.string(),
  fixCommit: z.string(),
  baseTree: z.string(),
  imageTag: z.string(),
  repeats: z.number(),
  p2p: z.array(z.string()),
  f2p: z.array(z.string()),
  flakyDropped: z.array(z.string()),
  offlineFailures: z.array(z.string()),
  interfaceCoupled: z.boolean(),
  coarseGrading: z.boolean(),
  warnings: z.array(z.string()),
});
export type TaskLock = z.infer<typeof TaskLock>;
