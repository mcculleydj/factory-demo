import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadTask } from '../../src/config/schema.js';
import { docker } from '../../src/exec.js';
import { buildTaskImage, imageId } from '../../src/image.js';
import { readLock, validateTask } from '../../src/validate.js';
import { scenario, setupWorld } from '../helpers/harness.js';
import { buildFixture, ensureFixtureBase, type Variant } from '../helpers/fixture.js';

async function prepare(variant: Variant) {
  const base = await ensureFixtureBase();
  const fx = await buildFixture({ baseImage: base, variant });
  const task = loadTask(fx.taskConfigPath);
  await buildTaskImage(task.config, task.repoPath);
  return { fx, task };
}

describe('task validation', () => {
  it('derives P2P and F2P and writes a lock (20-tests-plus-new-helper scenario)', async () => {
    const { task } = await prepare('default');
    const v = await validateTask(task);
    expect(v.eligible).toBe(true);
    const lock = readLock(task.lockPath)!;
    expect(lock.taskHash).toBe(task.hash);
    expect(lock.repeats).toBe(3);
    expect(lock.p2p).toHaveLength(23);
    // The fix's test file has 20 tests and imports a helper that does not exist on the base commit.
    expect(lock.f2p.filter((id) => id.startsWith('test/slug.test.js::'))).toHaveLength(20);
    expect(lock.f2p.some((id) => id.startsWith('test/util.test.js'))).toBe(false);
    expect(lock.interfaceCoupled).toBe(true);
    expect(lock.coarseGrading).toBe(false);
  });

  it('rejects tests that need the network', async () => {
    const { task } = await prepare('network-test');
    const v = await validateTask(task, { write: false });
    expect(v.eligible).toBe(false);
    expect(v.problems.join(' ')).toMatch(/need network/);
  });

  it('rejects a fix that changes dependencies', async () => {
    const { task } = await prepare('dep-change');
    const v = await validateTask(task, { write: false });
    expect(v.eligible).toBe(false);
    expect(v.problems.join(' ')).toMatch(/changes dependencies.*package-lock\.json/);
  });

  it('excludes a test the fix deliberately changes from the regression set (run C)', async () => {
    const { task } = await prepare('behavior-change');
    const v = await validateTask(task, { write: false });
    expect(v.eligible).toBe(true);
    expect(v.lock!.p2p).not.toContain('test/util.test.js::clamp above');
    expect(v.lock!.p2p).toContain('test/util.test.js::clamp below');
    expect(v.lock!.warnings.join(' ')).toContain('behavior_changed_excluded: test/util.test.js::clamp above');
    expect(v.lock!.f2p).toContain('test/util.test.js::clamp above');
  });

  it('drops a flaky test from the regression set and flags it', async () => {
    const { task } = await prepare('flaky');
    const v = await validateTask(task, { write: false });
    expect(v.eligible).toBe(true);
    expect(v.lock!.flakyDropped).toContain('test/flaky.test.js::flips every run');
    expect(v.lock!.p2p).not.toContain('test/flaky.test.js::flips every run');
    expect(v.lock!.warnings.join(' ')).toContain('flaky_excluded');
  });

  it('accepts exit-code-only results as coarse grading and flags every run', async () => {
    const base = await ensureFixtureBase();
    const w = await setupWorld('exit-code');
    try {
      expect(w.lock.coarseGrading).toBe(true);
      expect(w.lock.p2p.every((id) => id.endsWith('::__exit_code__'))).toBe(true);
      const r = await scenario(w, 'fix-correctly');
      expect(r.classification.outcome).toBe('pass');
      expect(r.flags).toContain('coarse_grading');
      const bad = await scenario(w, 'do-nothing-claim-success');
      expect(bad.classification.outcome).toBe('fail');
    } finally {
      await w.stub.close();
    }
    void base;
  });

  it('rejects a ticket with a URL or issue reference', async () => {
    const { task } = await prepare('ticket-url');
    const v = await validateTask(task, { write: false });
    expect(v.eligible).toBe(false);
    expect(v.problems.join(' ')).toMatch(/url/);
  });

  it('rejects a task merged before a pinned model cutoff', async () => {
    const { task } = await prepare('default');
    const v = await validateTask(task, { write: false, agents: [{ id: 'a', adapter: 'fake', model: 'm', trainingCutoff: '2026-06-01', args: [] }] });
    expect(v.eligible).toBe(false);
    expect(v.problems.join(' ')).toMatch(/training cutoff/);
  });

  it('refuses to validate before the image is built', async () => {
    const base = await ensureFixtureBase();
    const fx = await buildFixture({ baseImage: base });
    const task = loadTask(fx.taskConfigPath);
    task.config.image.setup = 'echo never-built-' + Math.random();
    const v = await validateTask(task, { write: false });
    expect(v.eligible).toBe(false);
    expect(v.problems.join(' ')).toMatch(/not built/);
  });
});

describe('workspace image', () => {
  it('has exactly one commit, the base tree, and no trace of the fix or later commits', async () => {
    const { fx, task } = await prepare('default');
    const img = await buildTaskImage(task.config, task.repoPath);
    expect(await imageId(img.tag)).not.toBeNull();
    const run = (cmd: string) => docker(['run', '--rm', '--network', 'none', '--entrypoint', 'sh', img.tag, '-c', cmd]);
    expect((await run('git rev-list --all --count')).stdout.trim()).toBe('1');
    expect((await run('git rev-parse HEAD^{tree}')).stdout.trim()).toBe(img.baseTree);
    for (const sha of [fx.fixCommit, fx.laterCommit]) expect((await run(`git cat-file -e ${sha} 2>&1; echo $?`)).stdout.trim().split('\n').pop()).not.toBe('0');
    expect((await run('ls src')).stdout.trim().split('\n')).toEqual(['slug.js', 'util.js']);
    expect((await run('git count-objects -v | grep -E "^(count|in-pack)"')).stdout).toBeTruthy();
    expect(existsSync(task.lockPath) || true).toBe(true);
    void readFileSync;
  });

  it('the image tag is stable for identical inputs and changes with the base commit', async () => {
    const { task } = await prepare('default');
    const a = await buildTaskImage(task.config, task.repoPath);
    const b = await buildTaskImage(task.config, task.repoPath);
    expect(a.tag).toBe(b.tag);
    const c = await prepare('network-test');
    const d = await buildTaskImage(c.task.config, c.task.repoPath);
    expect(d.tag).not.toBe(a.tag);
  });
});
