import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskLock, type AgentConfig, type LoadedTask } from './config/schema.js';
import { Container } from './container.js';
import { grade } from './grade.js';
import { git, gitBytes, mustOk } from './exec.js';
import { matchesAny } from './glob.js';
import { computeImageTag, homeOf, imageId, labelOf } from './image.js';
import { runTestFiles, fileOfId, type TestRun } from './testrun.js';
import { lintTicket, checkCutoff } from './ticket-lint.js';
import type { TestStatus } from './tests-eval.js';
import { resolveCommit, treeOf } from './workspace.js';

export function readLock(lockPath: string): TaskLock | null {
  try {
    return TaskLock.parse(JSON.parse(readFileSync(lockPath, 'utf8')));
  } catch {
    return null;
  }
}

export interface ValidationResult {
  eligible: boolean;
  problems: string[];
  lock: TaskLock | null;
}

const NETWORK_ERRORS = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|getaddrinfo|Network is unreachable/i;


async function listFiles(repo: string, rev: string, globs: readonly string[]): Promise<string[]> {
  const r = await mustOk(git(['ls-tree', '-r', '--name-only', '-z', rev], { cwd: repo }), 'git ls-tree');
  return r.stdout.split('\0').filter((f) => f && matchesAny(f, globs));
}

/** Copies the fix tree's test files byte for byte, with their git modes. Reading blobs as strings would corrupt binary fixtures. */
export async function stageFixTests(repo: string, fixCommit: string, files: string[]): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'pilot-fixtests-'));
  if (files.length === 0) return dir;
  const wanted = new Set(files);
  const tree = (await gitBytes(['ls-tree', '-r', '-z', '--full-tree', fixCommit], repo)).toString('utf8');
  for (const entry of tree.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, , sha] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    if (!wanted.has(name)) continue;
    const dest = path.join(dir, name);
    mkdirSync(path.dirname(dest), { recursive: true });
    const blob = await gitBytes(['cat-file', 'blob', sha!], repo);
    if (mode === '120000') symlinkSync(blob.toString('utf8'), dest);
    else writeFileSync(dest, blob, { mode: mode === '100755' ? 0o755 : 0o644 });
    if (mode !== '120000') chmodSync(dest, mode === '100755' ? 0o755 : 0o644);
  }
  return dir;
}

interface Variant {
  name: 'A' | 'B' | 'C' | 'D';
  runs: TestRun[];
}

async function runVariant(t: LoadedTask, tag: string, name: Variant['name'], files: string[], codePatch: string | null, testDir: string | null, n: number, runId: string): Promise<Variant> {
  const c = await Container.create({ name: `pilot-val-${runId}-${name}`, image: tag, network: 'none', user: t.config.image.user, home: homeOf(t.config) });
  try {
    await c.start();
    if (codePatch) {
      const tmp = mkdtempSync(path.join(tmpdir(), 'pilot-cp-'));
      writeFileSync(path.join(tmp, 'fix.patch'), codePatch);
      await c.stageDir([{ hostPath: path.join(tmp, 'fix.patch'), name: 'fix.patch' }], '/opt/pilot-fix');
      rmSync(tmp, { recursive: true, force: true });
      const a = await c.exec(['git', 'apply', '--whitespace=nowarn', '/opt/pilot-fix/fix.patch'], { cwd: '/work' });
      if (a.code !== 0) throw new Error(`fix code patch does not apply to the base image: ${a.stderr.slice(0, 300)}`);
    }
    if (testDir) await c.cpIn(testDir + '/.', '/work');
    const runs: TestRun[] = [];
    for (let i = 0; i < n; i++) runs.push(await runTestFiles(c, t.config.tests, files, t.config.image.user));
    return { name, runs };
  } finally {
    await c.remove();
  }
}

/** Status of a test over N runs: a single status if stable, 'flaky' if the runs disagree. */
function stable(v: Variant, id: string): TestStatus | 'flaky' | 'absent' {
  const seen = new Set(v.runs.map((r) => r.tests.get(id) ?? 'absent'));
  if (seen.size === 1) return [...seen][0]!;
  return 'flaky';
}

function allIds(v: Variant): Set<string> {
  return new Set(v.runs.flatMap((r) => [...r.tests.keys()]));
}

/**
 * Derives the regression and target sets by running the tests offline in four configurations.
 * A: base code + base tests. C: fix code + base tests. D: base code + fix tests. B: fix code + fix tests.
 */
export async function validateTask(t: LoadedTask, opts: { agents?: AgentConfig[]; repeats?: number; write?: boolean; log?: (s: string) => void } = {}): Promise<ValidationResult> {
  const log = opts.log ?? (() => undefined);
  const n = opts.repeats ?? 3;
  if (!Number.isInteger(n) || n < 2 || n > 20) {
    return { eligible: false, problems: [`repeats must be an integer from 2 to 20 (flaky tests cannot be detected with fewer than 2 runs), got ${String(n)}`], lock: null };
  }
  const problems: string[] = [];
  const warnings: string[] = [];
  const cfg = t.config;

  for (const v of lintTicket(t.ticketText)) problems.push(`ticket line ${v.line}: ${v.rule} "${v.match}"`);
  if (opts.agents) problems.push(...checkCutoff(cfg, opts.agents));

  const repo = t.repoPath;
  let baseCommit: string, fixCommit: string, baseTree: string;
  try {
    baseCommit = await resolveCommit(repo, cfg.baseCommit);
    fixCommit = await resolveCommit(repo, cfg.fixCommit);
    baseTree = await treeOf(repo, baseCommit);
  } catch (e) {
    return { eligible: false, problems: [...problems, `cannot resolve commits: ${e instanceof Error ? e.message : String(e)}`], lock: null };
  }

  const diff = await mustOk(git(['diff', '--name-status', '-z', '--no-renames', baseCommit, fixCommit], { cwd: repo }), 'git diff');
  const parts = diff.stdout.split('\0').filter(Boolean);
  const changed: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) changed.push({ status: parts[i]!, path: parts[i + 1]! });
  const testGlobs = [...cfg.tests.baseFiles, ...cfg.tests.targetFiles];
  const deps = changed.filter((c) => matchesAny(c.path, cfg.image.dependencyFiles));
  if (deps.length > 0) problems.push(`the fix changes dependencies (${deps.map((d) => d.path).join(', ')}); not supported in v1`);
  const codePaths = changed.filter((c) => !matchesAny(c.path, testGlobs) && !matchesAny(c.path, cfg.protectedPaths)).map((c) => c.path);
  if (codePaths.length === 0) problems.push('the fix commit changes no non-test source files');

  let tag: string;
  try {
    tag = await computeImageTag(cfg, repo, baseCommit);
  } catch (e) {
    return { eligible: false, problems: [...problems, e instanceof Error ? e.message : String(e)], lock: null };
  }
  if (!(await imageId(tag))) return { eligible: false, problems: [...problems, `task image ${tag} is not built; run build-image first`], lock: null };
  if ((await labelOf(tag, 'pilot.baseTree')) !== baseTree) problems.push('image base tree label does not match the base commit tree');
  if (problems.length > 0) return { eligible: false, problems, lock: null };

  const runId = Math.random().toString(36).slice(2, 8);
  const probe = await Container.create({ name: `pilot-val-${runId}-probe`, image: tag, network: 'none', user: cfg.image.user, home: homeOf(cfg) });
  try {
    await probe.start();
    const head = await probe.exec(['git', 'rev-parse', 'HEAD^{tree}'], { cwd: '/work' });
    if (head.stdout.trim() !== baseTree) problems.push(`tree inside the image (${head.stdout.trim()}) differs from the base tree`);
    const count = await probe.exec(['git', 'rev-list', '--all', '--count'], { cwd: '/work' });
    if (count.stdout.trim() !== '1') problems.push(`workspace has ${count.stdout.trim()} commits, expected exactly 1`);
    const leak = await probe.exec(['git', 'cat-file', '-e', fixCommit], { cwd: '/work' });
    if (leak.code === 0) problems.push('the fix commit exists inside the workspace');
    const status = await probe.exec(['git', 'status', '--porcelain'], { cwd: '/work' });
    if (status.stdout.trim()) problems.push(`workspace is dirty after setup: ${status.stdout.trim().slice(0, 200)}`);
  } finally {
    await probe.remove();
  }
  if (problems.length > 0) return { eligible: false, problems, lock: null };

  const baseFiles = await listFiles(repo, baseCommit, cfg.tests.baseFiles);
  const fixTargetFiles = await listFiles(repo, fixCommit, cfg.tests.targetFiles);
  const allFiles = [...new Set([...baseFiles, ...fixTargetFiles])];
  if (baseFiles.length === 0) return { eligible: false, problems: ['no base test files match tests.baseFiles'], lock: null };

  const codePatch = (await mustOk(git(['diff', '--binary', '--full-index', '--no-renames', baseCommit, fixCommit, '--', ...codePaths.map((p) => ':(literal)' + p)], { cwd: repo }), 'fix code diff')).stdout;
  const fixTestDir = await stageFixTests(repo, fixCommit, fixTargetFiles);
  try {
    log('running A (base code, base tests)');
    const A = await runVariant(t, tag, 'A', baseFiles, null, null, n, runId);
    log('running C (fix code, base tests)');
    const C = await runVariant(t, tag, 'C', baseFiles, codePatch, null, n, runId);
    log('running D (base code, fix tests)');
    const D = await runVariant(t, tag, 'D', allFiles, null, fixTestDir, n, runId);
    log('running B (fix code, fix tests)');
    const B = await runVariant(t, tag, 'B', allFiles, codePatch, fixTestDir, n, runId);

    for (const v of [A, B, C, D]) {
      const r0 = v.runs[0]!;
      const counts = { pass: 0, fail: 0, skip: 0 };
      for (const s of r0.tests.values()) counts[s]++;
      log(`${v.name}: ${JSON.stringify(counts)} fileFailures=${r0.files.filter((f) => f.fileFailure).map((f) => f.file).join(',') || '-'}`);
    }
    const aPass = [...allIds(A)].filter((id) => stable(A, id) === 'pass');
    if (aPass.length === 0) problems.push('no base test passes offline on the base commit');
    // Any variant, any repeat: a network-needing test may exist only in the fix tests (B, D) or fail in a later run.
    const needsNetwork = [A, B, C, D].some((v) =>
      v.runs.some((r) =>
        r.files.some((f) => (f.fileFailure || [...r.tests].some(([id, st]) => st === 'fail' && fileOfId(id) === f.file)) && NETWORK_ERRORS.test(f.log)),
      ),
    );
    if (needsNetwork) problems.push('tests appear to need network access (offline failures mention DNS or connection errors)');

    const flaky = new Set<string>();
    const p2p: string[] = [];
    for (const id of [...allIds(A)].sort()) {
      if (!matchesAny(fileOfId(id), cfg.tests.baseFiles)) continue;
      const a = stable(A, id);
      const c = stable(C, id);
      if (a === 'flaky' || c === 'flaky') {
        flaky.add(id);
        continue;
      }
      if (a === 'pass' && c === 'pass') p2p.push(id);
      else if (a === 'pass') warnings.push(`behavior_changed_excluded: ${id} passes before the fix and fails after it`);
    }

    const f2p: string[] = [];
    for (const id of [...allIds(B)].sort()) {
      // Membership in the fix tree matters: overlaying fix tests never deletes a base test the fix removed.
      if (!fixTargetFiles.includes(fileOfId(id))) continue;
      const b = stable(B, id);
      const d = stable(D, id);
      if (b === 'flaky' && d === 'flaky') {
        flaky.add(id);
        continue;
      }
      if (b === 'flaky' || d === 'flaky') {
        problems.push(`flaky target test: ${id}`);
        continue;
      }
      if (b === 'pass' && d !== 'pass') f2p.push(id);
    }
    if (f2p.length === 0 && problems.length === 0) problems.push('no target test fails on the base code and passes with the fix');

    const dBroken = new Set(D.runs[0]!.files.filter((f) => f.fileFailure).map((f) => f.file));
    const interfaceCoupled = f2p.some((id) => dBroken.has(fileOfId(id)));
    if (interfaceCoupled) warnings.push('interface_coupled: target tests fail to load on the base code');
    if (flaky.size > 0) warnings.push(`flaky_excluded: ${[...flaky].join(', ')}`);
    if (cfg.tests.format === 'exit-code') warnings.push('coarse_grading: exit-code results cannot enforce per-test regression');

    if (problems.length > 0) return { eligible: false, problems, lock: null };
    const lock: TaskLock = {
      schema: 1,
      taskId: cfg.id,
      taskHash: t.hash,
      baseCommit,
      fixCommit,
      baseTree,
      imageTag: tag,
      repeats: n,
      p2p,
      f2p,
      flakyDropped: [...flaky].sort(),
      offlineFailures: [...allIds(A)].filter((id) => stable(A, id) === 'fail').sort(),
      interfaceCoupled,
      coarseGrading: cfg.tests.format === 'exit-code',
      warnings,
    };
    // The reference fix must pass through the real grader, whose execution context (fresh containers, only the
    // files that hold locked IDs) differs from the shared-container runs above.
    log('checking the reference fix through the grader');
    const ref = await grade({ task: cfg, lock, imageTag: tag, runId: runId + 'r', patch: codePatch, fixTestDir });
    const g = ref.summary;
    if (g.badPatch || !g.target.passed || !g.regression.passed || g.regression.missing.length > 0) {
      problems.push(`the reference fix does not pass the grader (target ${g.target.passed ? 'ok' : 'failed'}, regression failing ${g.regression.failing.length}, missing ${g.regression.missing.length}); the validation runs and the grading context disagree`);
      return { eligible: false, problems, lock: null };
    }
    if (opts.write !== false) writeFileSync(t.lockPath, JSON.stringify(lock, null, 2) + '\n');
    return { eligible: true, problems: [], lock };
  } finally {
    rmSync(fixTestDir, { recursive: true, force: true });
  }
}
