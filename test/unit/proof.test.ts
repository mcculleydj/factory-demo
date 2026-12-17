import { describe, expect, it } from 'vitest';
import { FakeAdapter } from '../../src/agents/fake.js';
import { proveMainLoop } from '../../src/agents/proof.js';
import { classify } from '../../src/outcome.js';
import { PINNED } from '../helpers/obs.js';

const lines = (...e: object[]) => e.map((x) => JSON.stringify(x)).join('\n') + '\n';
const fake = new FakeAdapter({ behavior: 'x', fixFiles: {}, fixSha: 'abc' });
const base = { initModel: null, mainTurnModels: [], usageModels: null, completed: false };

describe('proveMainLoop', () => {
  it('init model alone is partial', () => {
    expect(proveMainLoop({ ...base, initModel: PINNED })).toEqual({ models: [PINNED], proof: 'partial' });
  });
  it('init model equal to the single usage model is complete', () => {
    expect(proveMainLoop({ ...base, initModel: PINNED, usageModels: [PINNED], completed: true })).toEqual({ models: [PINNED], proof: 'complete' });
  });
  it('several unlabelled usage models are ambiguous', () => {
    expect(proveMainLoop({ ...base, initModel: PINNED, usageModels: [PINNED, 'b'], completed: true }).proof).toBe('ambiguous');
  });
  it('labelled main turns with final usage are complete, without it partial', () => {
    expect(proveMainLoop({ ...base, mainTurnModels: [PINNED, PINNED], usageModels: [PINNED], completed: true }).proof).toBe('complete');
    expect(proveMainLoop({ ...base, mainTurnModels: [PINNED] }).proof).toBe('partial');
  });
  it('no evidence is none', () => {
    expect(proveMainLoop(base).proof).toBe('none');
  });
  it('a usage record from a killed run without completion is only partial', () => {
    const i = { ...base, initModel: PINNED, usageModels: [PINNED] };
    expect(proveMainLoop({ ...i, exit: { code: null, signal: 'SIGKILL', timedOut: true } }).proof).toBe('partial');
    expect(proveMainLoop({ ...i, completed: true, exit: { code: null, timedOut: true } }).proof).toBe('complete');
    expect(proveMainLoop({ ...i, exit: { code: 0, timedOut: false } }).proof).toBe('complete');
  });
});

describe('contradictory final usage (regression)', () => {
  const stdout = lines({ type: 'init', model: PINNED }, { type: 'usage', models: [{ id: 'droid-core' }] }, { type: 'done' });
  it('does not fall back to the init model as a pinned partial proof', () => {
    const o = fake.parseEvents(stdout, '');
    expect(o.mainLoop.proof).toBe('ambiguous');
    expect(o.mainLoop.models).toContain('droid-core');
  });
  it('is invalid when classified', () => {
    const observation = fake.parseEvents(stdout, '');
    const c = classify({ harnessFailure: undefined, agent: { timedOut: false, exitCode: 0 }, observation, pinnedModel: PINNED, tunnelToModelApi: true, contamination: [], grade: { noChanges: false, badPatch: false, target: { passed: true, loadError: false }, regression: { passed: true, failing: [], missing: [] } } });
    expect(c.outcome).toBe('invalid');
  });
});

describe('killed runs', () => {
  it('init only gives partial proof', () => {
    const o = fake.parseEvents(lines({ type: 'init', model: PINNED }), '', { code: null, signal: 'SIGKILL', timedOut: true });
    expect(o.mainLoop).toEqual({ models: [PINNED], proof: 'partial' });
  });
  it('a usage record without done from a timed-out run is partial', () => {
    const o = fake.parseEvents(lines({ type: 'init', model: PINNED }, { type: 'usage', models: [{ id: PINNED }] }), '', { code: null, timedOut: true });
    expect(o.mainLoop.proof).toBe('partial');
  });
});
