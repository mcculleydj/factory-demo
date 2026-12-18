import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTask } from '../../src/config/schema.js';
import { collectSavedPatches, compareRecords, loadDifferential, parseRecords, renderDifferentialMarkdown, summarizeVariant, type DifferentialReport } from '../../src/differential.js';
import { renderShow, renderSummary, renderTable, collectRuns } from '../../src/report.js';
import { writeAttempt } from '../helpers/results.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'pilot-diff-unit-'));
const lines = (...recs: object[]) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const spec = { examples: 2, oracle: 'tomllib' };

describe('parseRecords', () => {
  it('reads JSON lines and ignores stray log lines', () => {
    const m = parseRecords('warming up\n' + lines({ input: 'a', outcome: 'x' }, { input: 'b', outcome: 'y', oracle: 'y', detail: 'd' }));
    expect([...m.keys()]).toEqual(['a', 'b']);
    expect(m.get('b')).toMatchObject({ oracle: 'y', detail: 'd' });
  });
  it('rejects duplicates, bad shapes and empty output', () => {
    expect(() => parseRecords(lines({ input: 'a', outcome: 'x' }, { input: 'a', outcome: 'y' }))).toThrow(/duplicate/);
    expect(() => parseRecords(lines({ input: 'a' }))).toThrow(/lacks/);
    expect(() => parseRecords('nothing\n')).toThrow(/no result lines/);
  });
});

describe('compareRecords', () => {
  const ref = parseRecords(lines({ input: 'aaa', outcome: 'ok', oracle: 'ok' }, { input: 'b', outcome: 'ok', oracle: 'ok' }, { input: 'cc', outcome: 'ok', oracle: 'ok' }, { input: 'dddd', outcome: 'ok', oracle: 'ok' }));
  const variant = parseRecords(lines({ input: 'aaa', outcome: 'bad', oracle: 'ok' }, { input: 'b', outcome: 'ok', oracle: 'ok' }, { input: 'cc', outcome: 'bad', oracle: 'ok' }, { input: 'dddd', outcome: 'worse', oracle: 'ok' }));
  it('counts differing inputs and gives the shortest ones as examples', () => {
    const r = compareRecords(ref, variant, spec);
    if (r.status !== 'ok') throw new Error('expected ok');
    expect(r.inputs).toBe(4);
    expect(r.differing).toBe(3);
    expect(r.examples.map((e) => e.input)).toEqual(['cc', 'aaa']);
    expect(r.examples[0]).toMatchObject({ outcome: 'bad', reference: 'ok' });
  });
  it('reports agreement with the oracle for the variant', () => {
    const r = compareRecords(ref, variant, spec);
    if (r.status !== 'ok') throw new Error('expected ok');
    expect(r.oracle).toMatchObject({ name: 'tomllib', agree: 1, disagree: 3 });
    expect(r.oracle?.examples[0]).toEqual({ input: 'cc', outcome: 'bad', oracle: 'ok' });
  });
  it('has no oracle block when the runner emits none, and counts missing inputs as differing', () => {
    const r = compareRecords(parseRecords(lines({ input: 'a', outcome: 'x' }, { input: 'b', outcome: 'x' })), parseRecords(lines({ input: 'a', outcome: 'x' })), { examples: 3 });
    if (r.status !== 'ok') throw new Error('expected ok');
    expect(r.oracle).toBeUndefined();
    expect(r.differing).toBe(1);
    expect(r.examples[0]).toMatchObject({ input: 'b', outcome: '<no result>' });
  });
});

describe('wording', () => {
  it('says differs from reference and check error, never fail', () => {
    const all = [
      summarizeVariant({ status: 'ok', inputs: 10, differing: 3 }),
      summarizeVariant({ status: 'ok', inputs: 10, differing: 0 }),
      summarizeVariant({ status: 'check_error' }),
      summarizeVariant(null),
    ];
    expect(all[0]).toBe('differs from reference (3/10 inputs)');
    expect(all[2]).toBe('check error');
    for (const s of all) expect(s.toLowerCase()).not.toContain('fail');
  });
  it('the markdown report labels variants and keeps check errors in their own cell', () => {
    const rep: DifferentialReport = {
      schema: 1,
      description: 'd',
      specHash: 'h',
      seed: 13,
      oracle: 'tomllib',
      reference: { inputs: 4, oracle: { name: 'tomllib', agree: 3, disagree: 1, examples: [] } },
      variants: {
        base: { status: 'ok', inputs: 4, differing: 1, examples: [{ input: 'x|y', outcome: 'reject', reference: 'ok' }], oracle: { name: 'tomllib', agree: 2, disagree: 2, examples: [] } },
        'run/a/attempt-1': { status: 'check_error', error: 'the patch does not apply' },
      },
      durationMs: 1,
    };
    const md = renderDifferentialMarkdown('t', rep, { base: 'base code', 'run/a/attempt-1': 'a (run/a/attempt-1)' });
    expect(md).toContain('| base code | 4 | 1 | 2/4 | ok |');
    expect(md).toContain('| a (run/a/attempt-1) | - | - | - | check error: the patch does not apply |');
    expect(md).toContain('differs from reference. Input: `x\\|y`');
    expect(md.toLowerCase()).not.toMatch(/\bfail/);
  });
});

describe('task files', () => {
  const taskDir = () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'ticket.md'), 't');
    writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ id: 'x', repo: 'r', baseCommit: 'abcdefg', fixCommit: 'abcdefh', fixMergedAt: '2026-01-01', ticket: 'ticket.md', image: { base: 'b' }, tests: { baseFiles: ['a'], targetFiles: ['a'], command: 'true', format: 'exit-code' } }));
    return dir;
  };
  it('a differential declaration does not change the task hash, so locks stay valid', () => {
    const dir = taskDir();
    const before = loadTask(path.join(dir, 'task.json')).hash;
    mkdirSync(path.join(dir, 'differential'));
    writeFileSync(path.join(dir, 'differential', 'run.sh'), 'true');
    writeFileSync(path.join(dir, 'differential.json'), JSON.stringify({ schema: 1, description: 'd', command: 'sh /opt/pilot-diff/run.sh' }));
    const t = loadTask(path.join(dir, 'task.json'));
    expect(t.hash).toBe(before);
    const d = loadDifferential(t)!;
    expect(d.spec).toMatchObject({ seed: 13, examples: 5, timeoutSec: 600 });
    writeFileSync(path.join(dir, 'differential', 'run.sh'), 'false');
    expect(loadDifferential(t)!.hash).not.toBe(d.hash);
  });
  it('a task without the file has no check', () => {
    expect(loadDifferential({ dir: tmp() })).toBeNull();
  });
});

describe('saved patches', () => {
  it('collects agent.patch files of one task across suite runs', () => {
    const root = tmp();
    writeAttempt(root + '/run1', 't1', 'a', 1, {}, { 'agent.patch': 'P1' });
    writeAttempt(root + '/run2', 't1', 'b', 2, {}, { 'agent.patch': 'P2' });
    writeAttempt(root + '/run2', 't2', 'b', 1, {}, { 'agent.patch': 'other task' });
    expect(collectSavedPatches(root, 't1').map((p) => [p.id, p.agent, p.patch])).toEqual([['run1/a/attempt-1', 'a', 'P1'], ['run2/b/attempt-2', 'b', 'P2']]);
    expect(collectSavedPatches(path.join(root, 'none'), 't1')).toEqual([]);
  });
});

describe('summary and show', () => {
  it('shows the differential column only for runs that have a check, and never changes the verdict', () => {
    const root = tmp();
    const d1 = writeAttempt(root, 't1', 'a', 1, { outcome: 'pass' });
    const plain = renderTable(collectRuns(root).runs);
    expect(plain).not.toContain('Differential');
    const result = JSON.parse(readFileSync(path.join(d1, 'result.json'), 'utf8'));
    result.differential = { status: 'ok', inputs: 100, differing: 7 };
    writeFileSync(path.join(d1, 'result.json'), JSON.stringify(result));
    const runs = collectRuns(root).runs;
    const table = renderTable(runs);
    expect(table).toContain('Differential check (information only)');
    expect(table).toContain('differs from reference (7/100 inputs)');
    expect(runs[0]!.result.outcome).toBe('pass');
    expect(renderSummary(runs, null)).toContain('| 1 | 0 | 0 | 0 | 1/1 |');
    writeFileSync(path.join(d1, 'differential.json'), JSON.stringify({ variants: { patched: { examples: [{ input: 'in', outcome: 'a', reference: 'b' }], oracle: { name: 'tomllib', agree: 3, disagree: 1 } } } }));
    writeFileSync(path.join(d1, 'ticket.md'), 't');
    const show = renderShow(d1);
    expect(show).toContain('differs from reference (7/100 inputs)');
    expect(show).toContain('agrees with tomllib on 3 of 4 inputs');
    expect(show).toContain('patched a, reference b');
  });
});

