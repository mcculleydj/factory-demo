import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeAdapter } from '../../src/agents/fake.js';
import { loadTask, SuiteConfig, type TaskLock } from '../../src/config/schema.js';
import { runSuite, SmokeRequiredError } from '../../src/orchestrate.js';
import type { RunRequest } from '../../src/run.js';
import { smokeConfigHash, smokeKey, SmokeCache } from '../../src/smoke-cache.js';
import { writeAttempt } from '../helpers/results.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'pilot-orch-'));

function makeTask(dir: string, id: string, opts: { lock?: boolean; fixMergedAt?: string } = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'ticket.md'), 'Fix the thing.\n');
  writeFileSync(
    path.join(dir, id + '.json'),
    JSON.stringify({
      id,
      repo: '.',
      baseCommit: 'aaaaaaa',
      fixCommit: 'bbbbbbb',
      fixMergedAt: opts.fixMergedAt ?? '2026-01-01',
      ticket: 'ticket.md',
      image: { base: 'node:22' },
      tests: { baseFiles: ['t/*.js'], targetFiles: ['t/*.js'], command: 'node {file}', format: 'exit-code' },
    }),
  );
  const t = loadTask(path.join(dir, id + '.json'));
  if (opts.lock !== false) {
    const lock: TaskLock = { schema: 1, taskId: id, taskHash: t.hash, baseCommit: 'a', fixCommit: 'b', baseTree: 'c', imageTag: 'img:1', repeats: 3, p2p: ['p'], f2p: ['f'], flakyDropped: [], offlineFailures: [], interfaceCoupled: false, coarseGrading: false, warnings: [] };
    writeFileSync(t.lockPath, JSON.stringify(lock));
  }
  return t;
}

const suiteOf = (agents: object[], extra: object = {}) =>
  SuiteConfig.parse({ agents, tasks: ['x'], ...extra });
const fakeAgent = (id: string, adapter = 'fake') => ({ id, adapter, model: 'm', trainingCutoff: '2025-01-01' });
const adapterFor = () => new FakeAdapter({ behavior: 'noop', fixFiles: {}, fixSha: 'x' });

function recorder(outcomes: ('pass' | 'fail')[] = []) {
  const calls: { task: string; agent: string; attempt: number; mode: string; image: string }[] = [];
  const runner = async (req: RunRequest) => {
    calls.push({ task: req.task.config.id, agent: req.agent.id, attempt: req.attempt, mode: req.mode, image: req.imageTag });
    const o = outcomes[calls.length - 1] ?? 'pass';
    const dir = writeAttempt(path.join(req.resultsRoot, req.suiteRunId), req.task.config.id, req.agent.id, req.attempt, { outcome: o, reason: o === 'fail' ? 'target_failed' : null });
    return { dir, classification: { outcome: o, reason: null } } as never;
  };
  return { calls, runner };
}

describe('runSuite', () => {
  it('runs every task x agent x attempt and writes summary.md and index.json', async () => {
    const root = tmp();
    const t1 = makeTask(path.join(root, 't1'), 't1');
    const t2 = makeTask(path.join(root, 't2'), 't2');
    const rec = recorder(['pass', 'fail', 'pass']);
    const res = await runSuite({ suite: suiteOf([fakeAgent('a1'), fakeAgent('a2')]), tasks: [t1, t2], repeats: 3, resultsRoot: path.join(root, 'results'), suiteRunId: 'run1', hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: rec.runner });
    expect(res.attempted).toBe(12);
    expect(rec.calls.map((c) => `${c.task}/${c.agent}/${c.attempt}`)).toEqual(
      ['t1', 't2'].flatMap((t) => [1, 2, 3].flatMap((n) => ['a1', 'a2'].map((a) => `${t}/${a}/${n}`))),
    );
    expect(new Set(rec.calls.map((c) => c.mode))).toEqual(new Set(['real']));
    expect(rec.calls[0]!.image).toBe('img:1');
    expect(res.summary).toContain('2/3 pass (1 fail)');
    expect(readFileSync(path.join(res.suiteDir, 'summary.md'), 'utf8')).toBe(res.summary);
    expect(JSON.parse(readFileSync(path.join(res.suiteDir, 'index.json'), 'utf8')).meta.repeats).toBe(3);
  });

  it('uses the suite default of 1 repeat', async () => {
    const root = tmp();
    const rec = recorder();
    const res = await runSuite({ suite: suiteOf([fakeAgent('a1')]), tasks: [makeTask(path.join(root, 't1'), 't1')], resultsRoot: path.join(root, 'r'), hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: rec.runner });
    expect(res.attempted).toBe(1);
    expect(res.summary).toContain('n=1 is anecdotal');
  });

  it.each([0, 1.5, 101, NaN])('rejects repeats %s', async (n) => {
    const root = tmp();
    await expect(runSuite({ suite: suiteOf([fakeAgent('a1')]), tasks: [], repeats: n, resultsRoot: root, hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: recorder().runner })).rejects.toThrow(/repeats/);
  });

  it('records ineligible tasks (no lock, stale lock, cutoff) without running them', async () => {
    const root = tmp();
    const noLock = makeTask(path.join(root, 'n'), 'nolock', { lock: false });
    const stale = makeTask(path.join(root, 's'), 'stale');
    writeFileSync(stale.lockPath, JSON.stringify({ ...JSON.parse(readFileSync(stale.lockPath, 'utf8')), taskHash: 'old' }));
    const early = makeTask(path.join(root, 'e'), 'early', { fixMergedAt: '2024-06-01' });
    const rec = recorder();
    const res = await runSuite({ suite: suiteOf([fakeAgent('a1')]), tasks: [noLock, stale, early], resultsRoot: path.join(root, 'r'), hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: rec.runner });
    expect(res.attempted).toBe(0);
    expect(res.summary).toMatch(/\| nolock \| no \| no valid task.lock.json/);
    expect(res.summary).toMatch(/\| stale \| no \| task.lock.json does not match/);
    expect(res.summary).toMatch(/\| early \| no \| .*training cutoff/);
  });

  describe('smoke gate', () => {
    const real = fakeAgent('d1', 'droid');
    const suite = suiteOf([real]);
    const hash = smokeConfigHash({ adapter: 'droid', model: 'm', effort: undefined, args: [] }, suite.capabilities, 'off');

    it('refuses to start without a fresh pass and runs nothing', async () => {
      const root = tmp();
      const rec = recorder();
      const p = runSuite({ suite, tasks: [makeTask(path.join(root, 't'), 't')], resultsRoot: path.join(root, 'r'), hostEnv: {}, adapterFor, cliVersionFor: async () => '1.35.0', runner: rec.runner });
      await expect(p).rejects.toBeInstanceOf(SmokeRequiredError);
      await expect(p).rejects.toThrow(/d1/);
      expect(rec.calls).toHaveLength(0);
    });

    it('starts after a pass for that CLI version, and refuses again when the version changes', async () => {
      const root = tmp();
      const results = path.join(root, 'r');
      SmokeCache.load(results).record(smokeKey('droid', '1.35.0', hash), { passed: true, adapter: 'droid', cliVersion: '1.35.0' });
      const t = makeTask(path.join(root, 't'), 't');
      const rec = recorder();
      const ok = await runSuite({ suite, tasks: [t], resultsRoot: results, hostEnv: {}, adapterFor, cliVersionFor: async () => '1.35.0', runner: rec.runner });
      expect(ok.attempted).toBe(1);
      await expect(runSuite({ suite, tasks: [t], resultsRoot: results, hostEnv: {}, adapterFor, cliVersionFor: async () => '1.36.0', runner: rec.runner })).rejects.toBeInstanceOf(SmokeRequiredError);
    });
  });

  describe('agentId', () => {
    it('runs only the chosen agent and lists only it in the index', async () => {
      const root = tmp();
      const rec = recorder();
      const res = await runSuite({ suite: suiteOf([fakeAgent('a1'), fakeAgent('a2')]), tasks: [makeTask(path.join(root, 't'), 't')], agentId: 'a2', repeats: 2, resultsRoot: path.join(root, 'r'), suiteRunId: 'run1', hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: rec.runner });
      expect(rec.calls.map((c) => c.agent)).toEqual(['a2', 'a2']);
      expect(res.meta.agents.map((a) => a.id)).toEqual(['a2']);
      expect(readFileSync(path.join(res.suiteDir, 'summary.md'), 'utf8')).not.toContain('a1');
    });
    it('rejects an unknown agent before running anything', async () => {
      const root = tmp();
      const rec = recorder();
      await expect(runSuite({ suite: suiteOf([fakeAgent('a1')]), tasks: [makeTask(path.join(root, 't'), 't')], agentId: 'zz', resultsRoot: path.join(root, 'r'), hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: rec.runner })).rejects.toThrow(/no agent 'zz'.*a1/);
      expect(rec.calls).toHaveLength(0);
    });
    it('gates on the smoke pass of the chosen agent only', async () => {
      const root = tmp();
      const results = path.join(root, 'r');
      const suite = suiteOf([fakeAgent('d1', 'droid'), fakeAgent('c1', 'claude')]);
      const t = makeTask(path.join(root, 't'), 't');
      const rec = recorder();
      const run = (agentId: string) => runSuite({ suite, tasks: [t], agentId, resultsRoot: results, hostEnv: {}, adapterFor, cliVersionFor: async () => '1', runner: rec.runner });
      await expect(run('d1')).rejects.toThrow(/d1/);
      SmokeCache.load(results).record(smokeKey('droid', '1', smokeConfigHash({ adapter: 'droid', model: 'm', effort: undefined, args: [] }, suite.capabilities, 'off')), { passed: true, adapter: 'droid', cliVersion: '1' });
      expect((await run('d1')).attempted).toBe(1);
      await expect(run('c1')).rejects.toBeInstanceOf(SmokeRequiredError);
    });
  });

  describe('smoke pass expiry', () => {
    const real = fakeAgent('d1', 'droid');
    const T0 = Date.parse('2026-03-01T00:00:00Z');
    const setup = (extra: object = {}) => {
      const root = tmp();
      const suite = suiteOf([real], extra);
      const hash = smokeConfigHash({ adapter: 'droid', model: 'm', effort: undefined, args: [] }, suite.capabilities, 'off');
      const results = path.join(root, 'r');
      SmokeCache.load(results, { now: () => T0 }).record(smokeKey('droid', '1', hash), { passed: true, adapter: 'droid', cliVersion: '1' });
      return { suite, results, t: makeTask(path.join(root, 't'), 't') };
    };
    const go = (s: ReturnType<typeof setup>, now: number) =>
      runSuite({ suite: s.suite, tasks: [s.t], resultsRoot: s.results, hostEnv: {}, adapterFor, cliVersionFor: async () => '1', runner: recorder().runner, now: () => now });

    it('a pass older than 7 days (the default) no longer unlocks a run', async () => {
      const s = setup();
      expect((await go(s, T0 + 7 * 86_400_000)).attempted).toBe(1);
      await expect(go(s, T0 + 7 * 86_400_000 + 1)).rejects.toThrow(/expires after 7 day/);
    });

    it('the max age is configurable per suite', async () => {
      const s = setup({ smokeMaxAgeDays: 1 });
      await expect(go(s, T0 + 2 * 86_400_000)).rejects.toBeInstanceOf(SmokeRequiredError);
      expect((await go(s, T0 + 3_600_000)).attempted).toBe(1);
    });
  });

  it('refuses when the results directory is inside a repo and not ignored', async () => {
    const root = tmp();
    execFileSync('git', ['init', '-q'], { cwd: root });
    const rec = recorder();
    await expect(runSuite({ suite: suiteOf([fakeAgent('a1')]), tasks: [makeTask(path.join(root, 't'), 't')], resultsRoot: path.join(root, 'results'), hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: rec.runner })).rejects.toThrow(/not ignored/);
    expect(rec.calls).toHaveLength(0);
    writeFileSync(path.join(root, '.gitignore'), 'results/\n');
    expect((await runSuite({ suite: suiteOf([fakeAgent('a1')]), tasks: [makeTask(path.join(root, 't'), 't')], resultsRoot: path.join(root, 'results'), hostEnv: {}, adapterFor, cliVersionFor: async () => '0', runner: rec.runner })).attempted).toBe(1);
  });
});
