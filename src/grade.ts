import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TaskConfig, TaskLock } from './config/schema.js';
import { Container } from './container.js';
import { HarnessError } from './errors.js';
import type { GradeSummary } from './outcome.js';
import { fileOfId, runTestFiles, type TestRun } from './testrun.js';
import { homeOf } from './image.js';

export interface PhaseDetail {
  ran: boolean;
  files: { file: string; exitCode: number | null; fileFailure: boolean; parseError?: string }[];
  results: Record<string, string>;
  logs: string;
}

export interface GradeResult {
  summary: GradeSummary;
  regression: PhaseDetail;
  target: PhaseDetail;
  patchApplyLog: string;
  durationMs: number;
}

const unique = <T>(a: T[]): T[] => [...new Set(a)];

function detail(run: TestRun | null): PhaseDetail {
  if (!run) return { ran: false, files: [], results: {}, logs: '' };
  return {
    ran: true,
    files: run.files.map((f) => ({ file: f.file, exitCode: f.exitCode, fileFailure: f.fileFailure, parseError: f.parseError })),
    results: Object.fromEntries(run.tests),
    logs: run.files.map((f) => `=== ${f.file} (exit ${f.exitCode}) ===\n${f.log}`).join('\n'),
  };
}

export interface GradeInput {
  task: TaskConfig;
  lock: TaskLock;
  imageTag: string;
  runId: string;
  /** Unredacted patch text. Held in memory and a temp dir, never in the evidence bundle. */
  patch: string;
  /** Host directory holding the fix-version target test files, laid out as in the repo. */
  fixTestDir: string;
}

async function freshGrader(i: GradeInput, phase: string): Promise<Container> {
  try {
    const c = await Container.create({
      name: `pilot-grade-${i.runId}-${phase}`,
      image: i.imageTag,
      network: 'none',
      user: i.task.image.user,
      home: homeOf(i.task),
      memory: '2g',
    });
    try {
      await c.start();
    } catch (e) {
      await c.remove();
      throw e;
    }
    return c;
  } catch (e) {
    throw new HarnessError('grader', e instanceof Error ? e.message : String(e));
  }
}

async function applyPatch(c: Container, i: GradeInput): Promise<{ ok: boolean; log: string }> {
  if (i.patch.length === 0) return { ok: true, log: '' };
  const tmp = mkdtempSync(path.join(tmpdir(), 'pilot-patch-'));
  try {
    const f = path.join(tmp, 'agent.patch');
    writeFileSync(f, i.patch);
    await c.stageDir([{ hostPath: f, name: 'agent.patch' }], '/opt/pilot-grade');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const r = await c.execLaunched('git apply --whitespace=nowarn /opt/pilot-grade/agent.patch', { cwd: '/work', timeoutMs: 60_000 });
  return { ok: r.code === 0, log: r.stdout + r.stderr };
}

/**
 * Runs in fresh containers from the task image with no network and no credentials.
 * Phase 1 (regression): the patch on top of the base test files. Phase 2 (target): the fix-version
 * target test files added. The lock decides what must pass; nothing is recomputed here.
 */
export async function grade(i: GradeInput): Promise<GradeResult> {
  const started = Date.now();
  const user = i.task.image.user;
  const empty = detail(null);
  const base: GradeSummary = {
    noChanges: false,
    badPatch: false,
    target: { passed: false, loadError: false },
    regression: { passed: false, failing: [], missing: [] },
  };
  let reg: Container | null = null;
  let tgt: Container | null = null;
  try {
    reg = await freshGrader(i, 'reg');
    const applied = await applyPatch(reg, i);
    if (!applied.ok) return { summary: { ...base, badPatch: true }, regression: empty, target: empty, patchApplyLog: applied.log, durationMs: Date.now() - started };

    const p2pFiles = unique(i.lock.p2p.map(fileOfId));
    const regRun = await runTestFiles(reg, i.task.tests, p2pFiles, user);
    const failing: string[] = [];
    const missing: string[] = [];
    for (const id of i.lock.p2p) {
      const st = regRun.tests.get(id);
      const fileBroken = regRun.files.find((f) => f.file === fileOfId(id))?.fileFailure ?? false;
      // A file that failed as a whole vetoes every ID in it, whatever statuses were reported.
      if (fileBroken || st === 'fail') failing.push(id);
      else if (st === undefined || st === 'skip') missing.push(id);
    }

    tgt = await freshGrader(i, 'tgt');
    const appliedAgain = await applyPatch(tgt, i);
    if (!appliedAgain.ok) return { summary: { ...base, badPatch: true }, regression: detail(regRun), target: empty, patchApplyLog: applied.log + '\n[target phase]\n' + appliedAgain.log, durationMs: Date.now() - started };
    await tgt.cpIn(i.fixTestDir + '/.', '/work');
    const f2pFiles = unique(i.lock.f2p.map(fileOfId));
    const tgtRun = await runTestFiles(tgt, i.task.tests, f2pFiles, user);
    const brokenFiles = new Set(tgtRun.files.filter((f) => f.fileFailure).map((f) => f.file));
    const targetPassed = i.lock.f2p.length > 0 && i.lock.f2p.every((id) => tgtRun.tests.get(id) === 'pass' && !brokenFiles.has(fileOfId(id)));
    const loadError = tgtRun.files.some((f) => f.fileFailure);

    return {
      summary: {
        ...base,
        regression: { passed: failing.length === 0 && missing.length === 0, failing, missing },
        target: { passed: targetPassed, loadError: !targetPassed && loadError },
      },
      regression: detail(regRun),
      target: detail(tgtRun),
      patchApplyLog: applied.log,
      durationMs: Date.now() - started,
    };
  } finally {
    await Promise.all([reg?.remove(), tgt?.remove()]);
  }
}
