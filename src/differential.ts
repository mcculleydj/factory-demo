import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Container } from './container.js';
import { homeOf } from './image.js';
import type { LoadedTask } from './config/schema.js';
import { sha256 } from './util.js';

/**
 * Differential check: an input generator plus a runner, shipped with the task, that runs inside the
 * task image (no network) with a patch applied and prints one JSON object per line:
 *   {"input": string, "outcome": string, "oracle"?: string, "detail"?: string}
 * The harness runs it with the reference fix and with each variant and diffs the outcomes by input.
 * "oracle" is what an independent reference implementation (for example tomllib) did with the same input,
 * in the same vocabulary as "outcome". "detail" is shown in examples and never compared.
 * The result is information only: it never feeds outcome classification, flags, scoring or grading.
 *
 * The declaration lives in its own file next to task.json and is deliberately not part of the task hash,
 * so adding or changing a check does not invalidate a task lock.
 */
export const DifferentialSpec = z.object({
  schema: z.literal(1),
  description: z.string().min(1),
  /** Directory next to differential.json whose files are copied (flat) to /opt/pilot-diff in the container. */
  dir: z.string().default('differential'),
  /** Run in /work with PILOT_DIFF_SEED set. Must print JSON lines to stdout. */
  command: z.string().min(1),
  timeoutSec: z.number().int().positive().default(600),
  seed: z.number().int().default(13),
  examples: z.number().int().positive().default(5),
  /** Name of the independent implementation behind "oracle" lines, when the runner emits them. */
  oracle: z.string().optional(),
});
export type DifferentialSpec = z.infer<typeof DifferentialSpec>;

export interface LoadedDifferential {
  spec: DifferentialSpec;
  dir: string;
  hash: string;
}

export function loadDifferential(task: Pick<LoadedTask, 'dir'>): LoadedDifferential | null {
  const file = path.join(task.dir, 'differential.json');
  if (!existsSync(file)) return null;
  const parsed = DifferentialSpec.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success) throw new Error(`Invalid differential check ${file}: ${parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')}`);
  const dir = path.resolve(task.dir, parsed.data.dir);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => statSync(path.join(dir, f)).isFile()).sort() : [];
  if (files.length === 0) throw new Error(`differential check ${file}: directory ${dir} has no files`);
  const hash = sha256(JSON.stringify(parsed.data) + files.map((f) => f + readFileSync(path.join(dir, f), 'utf8')).join('\0'));
  return { spec: parsed.data, dir, hash };
}

export interface Record1 {
  input: string;
  outcome: string;
  oracle?: string;
  detail?: string;
}

/** Strict about shape, tolerant of stray non-JSON log lines. Duplicate inputs are an error: the diff would be ambiguous. */
export function parseRecords(stdout: string): Map<string, Record1> {
  const out = new Map<string, Record1>();
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    const r = v as Record<string, unknown>;
    if (typeof r.input !== 'string' || typeof r.outcome !== 'string') throw new Error('a result line lacks a string "input" or "outcome"');
    if (out.has(r.input)) throw new Error(`duplicate input in the check output: ${JSON.stringify(r.input.slice(0, 80))}`);
    out.set(r.input, { input: r.input, outcome: r.outcome, oracle: typeof r.oracle === 'string' ? r.oracle : undefined, detail: typeof r.detail === 'string' ? r.detail : undefined });
  }
  if (out.size === 0) throw new Error('the check printed no result lines');
  return out;
}

export interface Example {
  input: string;
  outcome: string;
  reference: string;
  detail?: string;
}

export interface Agreement {
  agree: number;
  disagree: number;
  examples: { input: string; outcome: string; oracle: string }[];
}

export type VariantReport =
  | {
      status: 'ok';
      inputs: number;
      differing: number;
      examples: Example[];
      /** Variant vs the oracle implementation, when the runner emits oracle lines. */
      oracle?: { name: string } & Agreement;
    }
  | { status: 'check_error'; error: string };

const MISSING = '<no result>';
const clip = (s: string, n = 160): string => (s.length > n ? s.slice(0, n) + '…' : s);

function agreement(recs: Map<string, Record1>, examples: number): Agreement | null {
  let agree = 0;
  const bad: { input: string; outcome: string; oracle: string }[] = [];
  let any = false;
  for (const r of recs.values()) {
    if (r.oracle === undefined) continue;
    any = true;
    if (r.oracle === r.outcome) agree++;
    else bad.push({ input: r.input, outcome: r.outcome, oracle: r.oracle });
  }
  if (!any) return null;
  return { agree, disagree: bad.length, examples: shortest(bad, examples) };
}

/** Shortest inputs first: the nearest thing to a minimized example without a shrinker. */
const shortest = <T extends { input: string }>(xs: T[], n: number): T[] =>
  [...xs].sort((a, b) => a.input.length - b.input.length || (a.input < b.input ? -1 : a.input > b.input ? 1 : 0)).slice(0, n).map((x) => ({ ...x, input: clip(x.input, 400) }));

/** Compares one variant's records with the reference fix's. Pure. */
export function compareRecords(reference: Map<string, Record1>, variant: Map<string, Record1>, spec: Pick<DifferentialSpec, 'examples' | 'oracle'>): VariantReport {
  const diffs: Example[] = [];
  const inputs = new Set([...reference.keys(), ...variant.keys()]);
  for (const input of inputs) {
    const v = variant.get(input);
    const r = reference.get(input);
    if (v?.outcome !== r?.outcome) diffs.push({ input, outcome: clip(v?.outcome ?? MISSING), reference: clip(r?.outcome ?? MISSING), detail: v?.detail ? clip(v.detail) : undefined });
  }
  const rep: VariantReport = { status: 'ok', inputs: inputs.size, differing: diffs.length, examples: shortest(diffs, spec.examples) };
  const ag = agreement(variant, spec.examples);
  if (ag) rep.oracle = { name: spec.oracle ?? 'oracle', ...ag };
  return rep;
}

export interface DifferentialVariant {
  id: string;
  /** Patch text to apply to the base workspace; empty means the base code. */
  patch: string;
}

export interface DifferentialInput {
  task: LoadedTask;
  differential: LoadedDifferential;
  imageTag: string;
  runId: string;
  referencePatch: string;
  variants: DifferentialVariant[];
}

export interface DifferentialReport {
  schema: 1;
  description: string;
  specHash: string;
  seed: number;
  oracle: string | null;
  /** The reference fix itself against the oracle, when there is one. */
  reference: { inputs: number; oracle?: { name: string } & Agreement } | { error: string };
  variants: Record<string, VariantReport>;
  durationMs: number;
}

async function runCheck(i: DifferentialInput, patch: string, label: string): Promise<Map<string, Record1>> {
  const { spec } = i.differential;
  const cfg = i.task.config;
  const c = await Container.create({ name: `pilot-diff-${i.runId}-${label}`, image: i.imageTag, network: 'none', user: cfg.image.user, home: homeOf(cfg), memory: '2g' });
  const tmp = mkdtempSync(path.join(tmpdir(), 'pilot-diff-'));
  try {
    await c.start();
    if (patch.length > 0) {
      writeFileSync(path.join(tmp, 'variant.patch'), patch);
      await c.stageDir([{ hostPath: path.join(tmp, 'variant.patch'), name: 'variant.patch' }], '/opt/pilot-diff-patch');
      const a = await c.execLaunched('git apply --whitespace=nowarn /opt/pilot-diff-patch/variant.patch', { cwd: '/work', timeoutMs: 60_000 });
      if (a.code !== 0) throw new Error('the patch does not apply to the base workspace: ' + (a.stdout + a.stderr).trim().slice(0, 300));
    }
    const files = readdirSync(i.differential.dir).filter((f) => statSync(path.join(i.differential.dir, f)).isFile());
    await c.stageDir(files.map((f) => ({ hostPath: path.join(i.differential.dir, f), name: f })), '/opt/pilot-diff');
    const r = await c.execLaunched(spec.command, { cwd: '/work', user: cfg.image.user, timeoutMs: spec.timeoutSec * 1000, env: { PILOT_DIFF_SEED: String(spec.seed) } });
    if (r.timedOut) throw new Error(`the check timed out after ${spec.timeoutSec}s`);
    if (r.truncated) throw new Error('the check output exceeded the capture limit');
    if (r.code !== 0) throw new Error(`the check exited with code ${r.code}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    return parseRecords(r.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    await c.remove();
  }
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Never throws and never decides anything: every failure becomes a "check_error" entry.
 * The reference fix runs first; each variant is compared with it, in a fresh container each.
 */
export async function runDifferential(i: DifferentialInput): Promise<DifferentialReport> {
  const started = Date.now();
  const { spec } = i.differential;
  const rep: DifferentialReport = { schema: 1, description: spec.description, specHash: i.differential.hash, seed: spec.seed, oracle: spec.oracle ?? null, reference: { error: 'not run' }, variants: {}, durationMs: 0 };
  let ref: Map<string, Record1> | null = null;
  try {
    ref = await runCheck(i, i.referencePatch, 'ref');
    const ag = agreement(ref, spec.examples);
    rep.reference = { inputs: ref.size, ...(ag ? { oracle: { name: spec.oracle ?? 'oracle', ...ag } } : {}) };
  } catch (e) {
    rep.reference = { error: msg(e) };
  }
  let n = 0;
  for (const v of i.variants) {
    if (!ref) {
      rep.variants[v.id] = { status: 'check_error', error: 'the reference fix could not be checked: ' + (rep.reference as { error: string }).error };
      continue;
    }
    try {
      rep.variants[v.id] = compareRecords(ref, await runCheck(i, v.patch, 'v' + n++), spec);
    } catch (e) {
      rep.variants[v.id] = { status: 'check_error', error: msg(e) };
    }
  }
  rep.durationMs = Date.now() - started;
  return rep;
}

/** One-cell summary for tables: never uses the word fail. */
export function summarizeVariant(v: { status?: string; inputs?: number; differing?: number } | undefined | null): string {
  if (!v) return '-';
  if (v.status === 'check_error') return 'check error';
  return v.differing === 0 ? `same as reference (${v.inputs} inputs)` : `differs from reference (${v.differing}/${v.inputs} inputs)`;
}

export interface SavedPatch {
  /** <suite-run>/<agent>/attempt-<n>, relative to the results root. */
  id: string;
  agent: string;
  patch: string;
}

/** Every saved agent.patch for a task under a results root. Reads only; runs nothing. */
export function collectSavedPatches(resultsRoot: string, taskId: string): SavedPatch[] {
  const out: SavedPatch[] = [];
  if (!existsSync(resultsRoot)) return out;
  for (const run of readdirSync(resultsRoot).sort()) {
    const taskDir = path.join(resultsRoot, run, taskId);
    if (!existsSync(taskDir) || !statSync(taskDir).isDirectory()) continue;
    for (const agent of readdirSync(taskDir).sort()) {
      const agentDir = path.join(taskDir, agent);
      if (!statSync(agentDir).isDirectory()) continue;
      for (const attempt of readdirSync(agentDir).sort()) {
        const f = path.join(agentDir, attempt, 'agent.patch');
        if (existsSync(f)) out.push({ id: `${run}/${agent}/${attempt}`, agent, patch: readFileSync(f, 'utf8') });
      }
    }
  }
  return out;
}

const esc = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, '\\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '?');

export function renderDifferentialMarkdown(taskId: string, rep: DifferentialReport, labels: Record<string, string> = {}): string {
  const o: string[] = [`## ${taskId}`, '', rep.description, '', `Seed ${rep.seed}. "Differs from reference" is information about behavior. It does not change any verdict.`, ''];
  const hasOracle = rep.oracle !== null;
  o.push(`| Variant | Inputs | Differs from reference | ${hasOracle ? `Agrees with ${rep.oracle} | ` : ''}Check |`);
  o.push(`|---|---|---|${hasOracle ? '---|' : ''}---|`);
  const refOracle = 'oracle' in rep.reference && rep.reference.oracle ? `${rep.reference.oracle.agree}/${rep.reference.oracle.agree + rep.reference.oracle.disagree}` : '-';
  o.push(`| maintainer fix (reference) | ${'inputs' in rep.reference ? rep.reference.inputs : '-'} | - | ${hasOracle ? refOracle + ' | ' : ''}${'error' in rep.reference ? 'check error: ' + esc(rep.reference.error) : 'ok'} |`);
  for (const [id, v] of Object.entries(rep.variants)) {
    const label = esc(labels[id] ?? id);
    if (v.status === 'check_error') o.push(`| ${label} | - | - | ${hasOracle ? '- | ' : ''}check error: ${esc(v.error)} |`);
    else o.push(`| ${label} | ${v.inputs} | ${v.differing} | ${hasOracle ? (v.oracle ? `${v.oracle.agree}/${v.oracle.agree + v.oracle.disagree}` : '-') + ' | ' : ''}ok |`);
  }
  for (const [id, v] of Object.entries(rep.variants)) {
    if (v.status !== 'ok' || (v.differing === 0 && !(v.oracle && v.oracle.disagree))) continue;
    o.push('', `### ${esc(labels[id] ?? id)}`);
    for (const e of v.examples) o.push('', `- differs from reference. Input: \`${esc(e.input).replace(/\`/g, "'")}\` variant: \`${esc(e.outcome)}\` reference: \`${esc(e.reference)}\``);
    for (const e of v.oracle?.examples ?? []) o.push('', `- disagrees with ${v.oracle!.name}. Input: \`${esc(e.input).replace(/\`/g, "'")}\` variant: \`${esc(e.outcome)}\` oracle: \`${esc(e.oracle)}\``);
  }
  return o.join('\n') + '\n';
}
