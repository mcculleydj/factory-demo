import { describe, expect, it } from 'vitest';
import { loadTask } from '../../src/config/schema.js';
import { buildTaskImage } from '../../src/image.js';
import { validateTask } from '../../src/validate.js';
import { scenario, setupWorld } from '../helpers/harness.js';
import { buildFixture, ensureFixtureBase } from '../helpers/fixture.js';

describe('triage: validation sees network needs in every variant', () => {
  it('a test that exists only in the fix tests and needs the network makes the task ineligible', async () => {
    const fx = await buildFixture({ baseImage: await ensureFixtureBase(), variant: 'late-network' });
    const task = loadTask(fx.taskConfigPath);
    await buildTaskImage(task.config, task.repoPath);
    const v = await validateTask(task, { write: false });
    expect(v.eligible).toBe(false);
    expect(v.problems.join(' ')).toMatch(/need network/);
  });
});

describe('triage: the run uses the validated image', () => {
  it('a run image that differs from the lock is a harness error before anything starts', async () => {
    const w = await setupWorld();
    try {
      const r = await scenario(w, 'fix-correctly', { lock: { ...w.lock, imageTag: 'pilot-task:someone-elses' } });
      expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'task_validation' });
    } finally {
      await w.stub.close();
    }
  });
});
