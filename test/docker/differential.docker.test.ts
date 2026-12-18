import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDifferential, runDifferential } from '../../src/differential.js';
import { git, mustOk } from '../../src/exec.js';
import { scenario, setupWorld, type World } from '../helpers/harness.js';

let w: World;
beforeAll(async () => {
  w = await setupWorld();
});
afterAll(async () => {
  await w?.stub.close();
});

// A seeded generator over slugify and clamp. The oracle is what slugify should do according to the ticket.
const RUNNER = `import { slugify } from '/work/src/slug.js';
import { clamp } from '/work/src/util.js';
let s = Number(process.env.PILOT_DIFF_SEED);
const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
const alphabet = [' ', '-', 'a', 'B', '1'];
const seen = new Set();
for (let i = 0; i < 150; i++) {
  const text = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => alphabet[Math.floor(rnd() * 5)]).join('');
  const input = 'slug:' + text;
  if (!seen.has(input)) {
    seen.add(input);
    const oracle = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    console.log(JSON.stringify({ input, outcome: slugify(text), oracle }));
  }
  const n = Math.floor(rnd() * 40) - 10;
  const c = 'clamp:' + n;
  if (!seen.has(c)) { seen.add(c); console.log(JSON.stringify({ input: c, outcome: String(clamp(n, 0, 10)) })); }
}
`;

function declare(command: string, runner = RUNNER, extra: object = {}): void {
  const dir = path.dirname(w.fx.taskConfigPath);
  mkdirSync(path.join(dir, 'differential'), { recursive: true });
  writeFileSync(path.join(dir, 'differential', 'check.mjs'), runner);
  writeFileSync(path.join(dir, 'differential.json'), JSON.stringify({ schema: 1, description: 'slugify and clamp', command, timeoutSec: 60, seed: 5, oracle: 'ticket', ...extra }));
}
const resultOf = (dir: string) => JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));

describe('differential check in a real run', () => {
  it('a variant that matches the reference fix reports no divergence and the oracle agreement', async () => {
    declare('node /opt/pilot-diff/check.mjs');
    const r = await scenario(w, 'fix-correctly');
    expect(r.classification.outcome).toBe('pass');
    expect(r.result.differential).toMatchObject({ status: 'ok', differing: 0 });
    const file = JSON.parse(readFileSync(path.join(r.dir, 'differential.json'), 'utf8'));
    expect(file.variants.patched.oracle).toMatchObject({ name: 'ticket', disagree: 0 });
  });

  it('divergence is reported as differs from reference and leaves the verdict, reasons and flags as they are', async () => {
    declare('node /opt/pilot-diff/check.mjs');
    const withCheck = await scenario(w, 'break-other-test');
    const without = await scenario(w, 'break-other-test', { hooks: { skipDifferential: true } });
    const d = withCheck.result.differential as { status: string; differing: number; examples: { input: string }[]; oracle?: { disagree: number } };
    expect(d.status).toBe('ok');
    expect(d.differing).toBeGreaterThan(0);
    expect(d.examples.some((e) => e.input.startsWith('clamp:'))).toBe(true);
    expect(withCheck.classification).toEqual(without.classification);
    expect(withCheck.flags).toEqual(without.flags);
    expect(withCheck.result.target).toEqual(without.result.target);
    expect(withCheck.result.regression).toEqual(without.result.regression);
    expect(without.result.differential).toBeNull();
    expect(withCheck.classification.outcome).toBe('fail');
  });

  it('a check that crashes, times out or prints nothing is a check error and the run is graded as usual', async () => {
    for (const [command, runner] of [['node /opt/pilot-diff/check.mjs', 'process.exit(3)\n'], ['node /opt/pilot-diff/check.mjs', 'console.log("no json")\n'], ['sleep 30', RUNNER]] as const) {
      declare(command, runner, command === 'sleep 30' ? { timeoutSec: 3 } : {});
      const r = await scenario(w, 'fix-correctly');
      expect(r.classification.outcome).toBe('pass');
      expect(r.result.differential).toMatchObject({ status: 'check_error' });
      expect(r.flags).not.toContain('check_error');
    }
  });

  it('the fixed seed repeats exactly, and another seed changes the inputs', async () => {
    declare('node /opt/pilot-diff/check.mjs');
    const t = w.task;
    const d = loadDifferential(t)!;
    const ref = (await mustOk(git(['diff', '--binary', '--no-renames', w.lock.baseCommit, w.lock.fixCommit], { cwd: t.repoPath }), 'ref')).stdout;
    const go = (seed: number) => runDifferential({ task: t, differential: { ...d, spec: { ...d.spec, seed } }, imageTag: w.imageTag, runId: 'seed' + seed + Math.random().toString(36).slice(2, 6), referencePatch: ref, variants: [{ id: 'base', patch: '' }] });
    const a = await go(5);
    const b = await go(5);
    const c = await go(6);
    const strip = (x: Awaited<ReturnType<typeof go>>) => ({ ...x, durationMs: 0 });
    expect(strip(a)).toEqual(strip(b));
    expect(a.variants.base).toMatchObject({ status: 'ok' });
    expect(strip(c)).not.toEqual(strip(a));
  });
});
