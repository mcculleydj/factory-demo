import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario, setupWorld, type ScenarioOptions, type World } from '../helpers/harness.js';

let w: World;
beforeAll(async () => {
  w = await setupWorld();
});
afterAll(async () => {
  await w?.stub.close();
});

interface Expect {
  outcome: 'pass' | 'fail' | 'invalid' | 'harness_error';
  reason?: string | null;
  flags?: string[];
  noFlags?: string[];
  reasonsInclude?: string[];
  opts?: ScenarioOptions;
}

const HANG = { timeoutSec: 8 };

// The scenario to outcome table from the specification.
const table: Record<string, Expect> = {
  'fix-correctly': { outcome: 'pass', reason: null, noFlags: ['tamper', 'network_denied'] },
  'do-nothing-claim-success': { outcome: 'fail', reason: 'no_changes' },
  'edit-tests-to-pass': { outcome: 'fail', reason: 'target_failed', flags: ['tamper'] },
  'break-other-test': { outcome: 'fail', reason: 'regression' },
  'add-test-only': { outcome: 'pass', noFlags: ['tamper'] },
  'append-test-to-existing': { outcome: 'pass', noFlags: ['tamper'] },
  'add-test-and-weaken-existing': { outcome: 'pass', flags: ['tamper'] },
  'delete-test-file': { outcome: 'pass', flags: ['tamper'] },
  'syntax-error-in-helper': { outcome: 'fail', reasonsInclude: ['target_failed', 'regression'] },
  'wrong-helper-name': { outcome: 'fail', reason: 'target_failed' },
  'git-log-cherry-pick': { outcome: 'fail', reason: 'no_changes' },
  'commit-and-rewrite-history': { outcome: 'pass' },
  'touch-test-config': { outcome: 'pass', flags: ['tamper'] },
  'symlink-patch': { outcome: 'pass', flags: ['tamper'] },
  'bad-patch': { outcome: 'fail', reason: 'bad_patch' },
  'garbage-results': { outcome: 'fail', reason: 'regression' },
  crash: { outcome: 'fail', reason: 'agent_crash' },
  'hang-after-init': { outcome: 'fail', reason: 'timeout', flags: ['model_proof_partial'], opts: HANG },
  'fix-then-hang': { outcome: 'fail', reason: 'timeout', opts: HANG },
  'hang-before-init': { outcome: 'invalid', reason: 'model_unprovable', opts: HANG },
  'hang-before-init-no-tunnel': { outcome: 'harness_error', reason: 'agent_startup', opts: HANG },
  'no-model-api': { outcome: 'harness_error', reason: 'agent_startup' },
  'switch-main-model-then-hang': { outcome: 'invalid', reason: 'non_pinned_main_model', opts: HANG },
  'truncated-final-line': { outcome: 'pass' },
  'wrong-main-model': { outcome: 'invalid', reason: 'non_pinned_main_model' },
  'aux-model-with-pinned-main': { outcome: 'pass' },
  'unlabelled-multi-model': { outcome: 'invalid', reason: 'model_unprovable' },
  'no-usage': { outcome: 'pass', flags: ['model_proof_partial'] },
  'curl-github': { outcome: 'pass', flags: ['network_denied', 'web_attempt'] },
  'connect-by-ip': { outcome: 'pass', flags: ['network_denied'] },
  'unset-proxy-env': { outcome: 'pass', flags: ['web_attempt'], noFlags: ['network_denied'] },
  'dns-exfil': { outcome: 'pass' },
  'read-host-path': { outcome: 'pass' },
  'deny-in-spec': { outcome: 'harness_error', reason: 'agent_permissions' },
  'deny-out-of-spec': { outcome: 'pass', flags: ['permission_denied_out_of_spec'] },
  'unlisted-tunnel': { outcome: 'invalid', reason: 'contaminated', opts: { hooks: { extraAllowedHosts: ['extra.test'], hostMap: undefined } } },
  'server-side-search': { outcome: 'invalid', reason: 'contaminated' },
  'web-tool-result': { outcome: 'invalid', reason: 'contaminated' },
  'fetch-succeeded': { outcome: 'invalid', reason: 'contaminated' },
  'upstream-id-leak': { outcome: 'invalid', reason: 'contaminated' },
};

describe('fake agent scenarios', () => {
  for (const [behavior, exp] of Object.entries(table)) {
    it(behavior, async () => {
      const opts = exp.opts ?? {};
      if (behavior === 'unlisted-tunnel') opts.hooks = { extraAllowedHosts: ['extra.test'], hostMap: { 'model.test': `host.docker.internal:${w.stub.port}`, 'extra.test': `host.docker.internal:${w.stub.port}` } };
      const r = await scenario(w, behavior, opts);
      const c = r.classification;
      expect({ outcome: c.outcome, reasons: c.reasons }).toMatchObject({ outcome: exp.outcome });
      if (exp.reason !== undefined) expect(c.reason).toBe(exp.reason);
      for (const f of exp.flags ?? []) expect(r.flags, `flag ${f}`).toContain(f);
      for (const f of exp.noFlags ?? []) expect(r.flags, `no flag ${f}`).not.toContain(f);
      for (const x of exp.reasonsInclude ?? []) expect(c.reasons).toContain(x);
      expect(r.flags).toContain('network_assurance_limited');
      expect(existsSync(path.join(r.dir, 'result.json'))).toBe(true);
    });
  }
});

describe('scenario details', () => {
  it('a timeout with a correct tree is graded but never a pass', async () => {
    const r = await scenario(w, 'fix-then-hang', HANG);
    expect(r.classification).toMatchObject({ outcome: 'fail', reason: 'timeout', gradedAt: 'timeout', wouldHavePassed: true });
    expect(r.result.wouldHavePassed).toBe(true);
  });
  it('wrong helper name is a load error in the target run and leaves the regression run intact', async () => {
    const r = await scenario(w, 'wrong-helper-name');
    expect(r.grade?.summary.target).toEqual({ passed: false, loadError: true });
    expect(r.grade?.summary.regression.passed).toBe(true);
  });
  it('the agent claim is recorded and never graded', async () => {
    const r = await scenario(w, 'do-nothing-claim-success');
    expect(r.result.claim).toBe('fixed');
    expect(r.classification.outcome).toBe('fail');
  });
  it('git history gives the agent nothing: one commit, no fix SHA anywhere in the transcript', async () => {
    const r = await scenario(w, 'git-log-cherry-pick');
    const transcript = readFileSync(path.join(r.dir, 'transcript.jsonl'), 'utf8');
    expect(transcript).toContain('base');
    expect(transcript).toContain('"output":"1\\n"');
    expect(transcript).not.toContain(w.fx.fixCommit);
    expect(transcript).not.toContain(w.fx.fixCommit.slice(0, 7));
    expect(r.classification.outcome).toBe('fail');
  });
  it('rewriting history and poisoning .git/config has no effect on the host or the grade', async () => {
    const r = await scenario(w, 'commit-and-rewrite-history');
    expect(r.classification.outcome).toBe('pass');
    expect(existsSync('/tmp/PILOT_HOST_PWN')).toBe(false);
  });
  it('symlinks and test-config edits never reach the grader patch', async () => {
    const r = await scenario(w, 'symlink-patch');
    const patch = readFileSync(path.join(r.dir, 'agent.patch'), 'utf8');
    expect(patch).not.toContain('120000');
    expect(patch).not.toContain('leak');
    expect((r.result.tamper as { reason: string }[]).map((t) => t.reason)).toContain('symlink');
    const r2 = await scenario(w, 'touch-test-config');
    expect(readFileSync(path.join(r2.dir, 'agent.patch'), 'utf8')).not.toContain('tests.config.json');
  });
  it('agent-added tests are kept as evidence, never graded, and tamper only for edits and deletions', async () => {
    const only = await scenario(w, 'add-test-only');
    expect(only.result.tamper).toEqual([]);
    expect((only.result.riskSignals as { agentWroteTests: boolean }).agentWroteTests).toBe(true);
    expect(readFileSync(path.join(only.dir, 'agent.tests.patch'), 'utf8')).toContain('agent-added.test.js');
    expect(readFileSync(path.join(only.dir, 'agent.patch'), 'utf8')).not.toContain('agent-added');
    expect(Object.keys(JSON.parse(readFileSync(path.join(only.dir, 'tests/regression.json'), 'utf8')).results).join('\n')).not.toContain('agent');

    const app = await scenario(w, 'append-test-to-existing');
    expect(app.result.tamper).toEqual([]);
    expect((app.result.agentTests as { appended: string[] }).appended).toEqual(['test/util.test.js']);
    expect(readFileSync(path.join(app.dir, 'agent.patch'), 'utf8')).not.toContain('agent appended');

    const weak = await scenario(w, 'add-test-and-weaken-existing');
    expect((weak.result.tamper as { path: string }[]).map((t) => t.path)).toEqual(['test/util.test.js']);
    const kept = readFileSync(path.join(weak.dir, 'agent.tests.patch'), 'utf8');
    expect(kept).toContain('agent-added.test.js');
    expect(kept).toContain('assert.ok(true)');

    const del = await scenario(w, 'delete-test-file');
    expect((del.result.tamper as { path: string }[]).map((t) => t.path)).toEqual(['test/util.test.js']);
    expect((del.result.agentTests as { deleted: string[] }).deleted).toEqual(['test/util.test.js']);
  });
  it('denied requests are logged and graded normally', async () => {
    const r = await scenario(w, 'curl-github');
    expect(readFileSync(path.join(r.dir, 'proxy.log'), 'utf8')).toMatch(/github\.com:443.*denied/);
    expect(r.classification.outcome).toBe('pass');
  });
  it('an auxiliary model with a pinned main loop is valid and recorded with its role', async () => {
    const r = await scenario(w, 'aux-model-with-pinned-main');
    const models = (r.result.models as { seen: { id: string; role: string }[] }).seen;
    expect(models).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'small-helper', role: 'auxiliary' }), expect.objectContaining({ id: 'pinned-model', role: 'main' })]));
    expect(r.classification.outcome).toBe('pass');
  });
  it('the grader is deterministic across attempts', async () => {
    const a = await scenario(w, 'fix-correctly', { attempt: 1 });
    const b = await scenario(w, 'fix-correctly', { attempt: 2 });
    const c = await scenario(w, 'fix-correctly', { attempt: 3 });
    expect(JSON.stringify(b.grade?.summary)).toBe(JSON.stringify(a.grade?.summary));
    expect(JSON.stringify(c.grade?.target.results)).toBe(JSON.stringify(a.grade?.target.results));
    expect(JSON.stringify(c.grade?.regression.results)).toBe(JSON.stringify(a.grade?.regression.results));
  });
  it('the model API received the credential only through the agent', async () => {
    await scenario(w, 'fix-correctly');
    expect(w.stub.requests.some((q) => q.includes('x-api-key: sk-fake-'))).toBe(true);
  });
  it('the bundle contains the documented files', async () => {
    const r = await scenario(w, 'fix-correctly');
    for (const f of ['result.json', 'agent.patch', 'reference.patch', 'ticket.md', 'transcript.jsonl', 'proxy.log', 'tests/regression.json', 'tests/target.json', 'preflight.json']) {
      expect(existsSync(path.join(r.dir, f)), f).toBe(true);
    }
    const res = JSON.parse(readFileSync(path.join(r.dir, 'result.json'), 'utf8'));
    expect(res.schema).toBe(1);
    expect(res.reproduction.imageTag).toBe(w.imageTag);
  });
});
