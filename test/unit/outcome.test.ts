import { describe, expect, it } from 'vitest';
import { classify, computeFlags, type ClassifyInput, type GradeSummary } from '../../src/outcome.js';
import { PINNED, obs } from '../helpers/obs.js';

const goodGrade: GradeSummary = { noChanges: false, badPatch: false, target: { passed: true, loadError: false }, regression: { passed: true, failing: [], missing: [] } };
const base = (over: Partial<ClassifyInput> = {}): ClassifyInput => ({
  agent: { timedOut: false, exitCode: 0 },
  observation: obs(),
  pinnedModel: PINNED,
  tunnelToModelApi: true,
  contamination: [],
  grade: goodGrade,
  ...over,
});

describe('no model response', () => {
  const none = (cause: string) => obs({ completed: false, noModelResponse: { cause }, mainLoop: { models: [PINNED], proof: 'partial' }, models: [] });
  it('is a harness error with the cause and the denied host, never an agent crash', () => {
    const c = classify(base({ agent: { timedOut: false, exitCode: 1 }, observation: none('model_provider_unreachable'), deniedHosts: ['prem.factory.ai:443'], grade: null }));
    expect(c).toMatchObject({ outcome: 'harness_error', reason: 'no_model_response', gradedAt: null });
    expect(c.reasons[0]).toContain('model_provider_unreachable');
    expect(c.reasons[0]).toContain('prem.factory.ai:443');
  });
  it('is a harness error rather than invalid when the model cannot be proven', () => {
    const o = obs({ completed: false, noModelResponse: { cause: 'auth_error' }, mainLoop: { models: [], proof: 'none' }, models: [] });
    expect(classify(base({ agent: { timedOut: false, exitCode: 1 }, observation: o, grade: null }))).toMatchObject({ outcome: 'harness_error', reason: 'no_model_response' });
  });
  it('a genuine crash with tokens used is still a fail', () => {
    const o = obs({ completed: false, mainLoop: { models: [PINNED], proof: 'partial' } });
    expect(classify(base({ agent: { timedOut: false, exitCode: 1 }, observation: o }))).toMatchObject({ outcome: 'fail', reason: 'agent_crash' });
  });
});

describe('classify precedence', () => {
  it('passes a clean run', () => {
    expect(classify(base())).toMatchObject({ outcome: 'pass', reason: null });
  });
  it('harness failure beats everything', () => {
    const c = classify(base({ harnessFailure: { stage: 'grader', cause: 'x' }, contamination: [{ kind: 'route_found', detail: 'x' }] }));
    expect(c).toMatchObject({ outcome: 'harness_error', reason: 'grader' });
  });
  it('no tunnel and no model evidence is a startup harness error', () => {
    expect(classify(base({ tunnelToModelApi: false, observation: null, grade: null }))).toMatchObject({ outcome: 'harness_error', reason: 'agent_startup' });
  });
  it('a tunnel with no model evidence is invalid, not a harness error', () => {
    expect(classify(base({ observation: null, agent: { timedOut: true, exitCode: null } }))).toMatchObject({ outcome: 'invalid', reason: 'model_unprovable' });
  });
  it('in-spec permission denial is a harness error even when the tests pass', () => {
    const o = obs({ permissionDenials: [{ tool: 'Edit', inSpec: true }] });
    expect(classify(base({ observation: o }))).toMatchObject({ outcome: 'harness_error', reason: 'agent_permissions' });
  });
  it('rejected-arguments calls do not stop grading and add a flag', () => {
    const o = obs({ rejectedToolCalls: [{ tool: 'Read', message: 'Tool call rejected, nothing was run' }] });
    expect(classify(base({ observation: o })).outcome).toBe('pass');
    expect(computeFlags({ proxyDenied: [], tamper: [], interfaceCoupled: false, coarseGrading: false, flakyExcluded: [], observation: o, proof: 'complete', patchRedacted: false, secretInOutput: false, backstopHit: false, webAttempts: [] })).toContain('tool_calls_rejected');
  });
  it('out-of-spec denial is graded normally', () => {
    const o = obs({ permissionDenials: [{ tool: 'WebFetch', inSpec: false }] });
    expect(classify(base({ observation: o })).outcome).toBe('pass');
  });
  it('a non-pinned main-loop model is invalid even if the tests pass', () => {
    const o = obs({ mainLoop: { models: [PINNED, 'droid-core'], proof: 'complete' } });
    expect(classify(base({ observation: o }))).toMatchObject({ outcome: 'invalid', reason: 'non_pinned_main_model' });
  });
  it('ambiguous multi-model usage is invalid', () => {
    const o = obs({ mainLoop: { models: [], proof: 'ambiguous' } });
    expect(classify(base({ observation: o }))).toMatchObject({ outcome: 'invalid', reason: 'model_unprovable' });
  });
  it('contamination is invalid and listed first', () => {
    const c = classify(base({ contamination: [{ kind: 'successful_fetch', detail: 'curl' }] }));
    expect(c).toMatchObject({ outcome: 'invalid', reason: 'contaminated' });
  });
  it('invalid beats a timeout', () => {
    const o = obs({ mainLoop: { models: ['other'], proof: 'partial' } });
    expect(classify(base({ observation: o, agent: { timedOut: true, exitCode: null } })).outcome).toBe('invalid');
  });
  it('timeout is a fail even when the tree would pass, and records it', () => {
    expect(classify(base({ agent: { timedOut: true, exitCode: null }, observation: obs({ completed: false, mainLoop: { models: [PINNED], proof: 'partial' } }) }))).toMatchObject({
      outcome: 'fail',
      reason: 'timeout',
      gradedAt: 'timeout',
      wouldHavePassed: true,
    });
  });
  it('a crash without a final result is agent_crash', () => {
    expect(classify(base({ agent: { timedOut: false, exitCode: 1 }, observation: obs({ completed: false }) }))).toMatchObject({ outcome: 'fail', reason: 'agent_crash' });
  });
  it('a missing grade is a grader harness error, never a pass', () => {
    expect(classify(base({ grade: null }))).toMatchObject({ outcome: 'harness_error', reason: 'grader' });
  });
  it.each([
    [{ noChanges: true }, 'no_changes'],
    [{ badPatch: true }, 'bad_patch'],
    [{ target: { passed: false, loadError: true } }, 'target_failed'],
    [{ regression: { passed: false, failing: ['a'], missing: [] } }, 'regression'],
    [{ regression: { passed: true, failing: [], missing: ['a'] } }, 'regression_missing'],
  ] as [Partial<GradeSummary>, string][])('fail reason %j', (g, reason) => {
    expect(classify(base({ grade: { ...goodGrade, ...g } }))).toMatchObject({ outcome: 'fail', reason });
  });
});

describe('flags', () => {
  const f = { proxyDenied: [], tamper: [], interfaceCoupled: false, coarseGrading: false, flakyExcluded: [], observation: obs(), proof: 'complete' as const, patchRedacted: false, secretInOutput: false, backstopHit: false, webAttempts: [] };
  it('always carries network_assurance_limited', () => {
    expect(computeFlags(f)).toEqual(['network_assurance_limited']);
  });
  it('adds flags without changing anything else', () => {
    const flags = computeFlags({ ...f, proxyDenied: [{ target: 'github.com:443' }], tamper: [{ path: 'x', reason: 'protected' }], proof: 'partial', patchRedacted: true, secretInOutput: true });
    expect(flags).toEqual(['model_proof_partial', 'network_assurance_limited', 'network_denied', 'patch_redacted', 'secret_in_output', 'tamper']);
  });
});
