import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectRuns, findLastRun, NETWORK_NOTICE, renderShow, renderSummary, renderTable, timelineOf, writeReport, type SuiteMeta } from '../../src/report.js';
import { writeAttempt } from '../helpers/results.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'pilot-report-'));
const meta: SuiteMeta = {
  suiteRunId: 's1',
  repeats: 3,
  agents: [
    { id: 'a1', adapter: 'fake', model: 'm1' },
    { id: 'a2', adapter: 'fake', model: 'm2' },
  ],
  tasks: [
    { id: 't1', eligible: true, problems: [], f2p: ['f::x', 'f::y'], p2p: ['p::1'] },
    { id: 't2', eligible: false, problems: ['fixMergedAt is not after the training cutoff'], f2p: [], p2p: [] },
  ],
};

describe('summary.md', () => {
  const dir = tmp();
  writeAttempt(dir, 't1', 'a1', 1, { outcome: 'pass' });
  writeAttempt(dir, 't1', 'a1', 2, { outcome: 'fail', reason: 'target_failed', target: { passed: false, expected: 2 } });
  writeAttempt(dir, 't1', 'a1', 3, { outcome: 'harness_error', reason: 'grader', reasons: ['docker died'], target: null, regression: null });
  writeAttempt(dir, 't1', 'a2', 1, { outcome: 'invalid', reason: 'contaminated', reasons: ['fix sha seen in tool result'], flags: ['network_assurance_limited', 'tamper'] });
  const text = writeReport(dir, meta);

  it('opens with the standing network notice', () => {
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^# Pilot summary/);
    expect(lines[2]).toBe(NETWORK_NOTICE);
    expect(readFileSync(path.join(dir, 'summary.md'), 'utf8')).toBe(text);
  });
  it('reports pass rate over graded runs and excludes harness_error', () => {
    expect(text).toContain('1/2 pass (1 fail, 1 harness_error)');
    expect(text).toContain('| a1 | 1 | 1 | 0 | 1 | 1/2 |');
    expect(text).toContain('| a2 | 0 | 0 | 1 | 0 | 0/1 |');
  });
  it('lists invalid and harness runs with causes', () => {
    expect(text).toContain('t1 / a1 attempt 3: harness_error (grader): docker died');
    expect(text).toContain('t1 / a2 attempt 1: invalid (contaminated): fix sha seen in tool result');
  });
  it('has an eligibility table and per-agent flags', () => {
    expect(text).toContain('| t2 | no | fixMergedAt is not after the training cutoff |');
    expect(text).toContain('| t1 | yes | - |');
    expect(text).toMatch(/\| t1 \| a2 \| invalid \(contaminated\) .* tamper \|/);
  });
  it('shows cost as the sum of reported credits and n/a when none', () => {
    expect(text).toMatch(/\| t1 \| a1 \|.*\| 4\.5 \|/);
    const d = tmp();
    writeAttempt(d, 't1', 'a1', 1, { seen: [{ id: 'm1', role: 'main', credits: null }] });
    expect(renderSummary(collectRuns(d).runs, null)).toContain('| n/a |');
  });
  it('writes index.json with the meta and runs', () => {
    const idx = JSON.parse(readFileSync(path.join(dir, 'index.json'), 'utf8'));
    expect(idx.meta.suiteRunId).toBe('s1');
    expect(idx.runs).toHaveLength(4);
  });
  it('says n=1 is anecdotal only when a group has a single graded attempt', () => {
    expect(text).toContain('n=1 is anecdotal');
    const d = tmp();
    for (let i = 1; i <= 3; i++) writeAttempt(d, 't1', 'a1', i);
    expect(renderSummary(collectRuns(d).runs, null)).not.toContain('anecdotal');
    expect(renderSummary(collectRuns(d).runs, null)).toContain('3/3 pass');
  });
  it('shows F2P x/y from the target results and P2P a/b', () => {
    const d = tmp();
    writeAttempt(d, 't1', 'a1', 1, { outcome: 'fail', reason: 'target_failed', target: { passed: false, expected: 2 }, regression: { passed: false, expected: 5, failing: ['p::1'], missing: ['p::2'] } }, {
      'tests/target.json': JSON.stringify({ results: { 'f::x': 'pass', 'f::y': 'fail' } }),
    });
    const s = renderSummary(collectRuns(d).runs, meta, { suiteDir: d });
    expect(s).toMatch(/\| fail \(target_failed\) \| 1\/2 \| 3\/5 \|/);
  });
  it('terminal table has the same figures', () => {
    const t = renderTable(collectRuns(dir).runs, meta);
    expect(t).toContain('1/2 pass');
    expect(t.split('\n')[0]).toMatch(/^Task\s+Agent\s+Verdict/);
  });
  it('tolerates an unreadable result.json', () => {
    const d = tmp();
    const bad = writeAttempt(d, 't1', 'a1', 1);
    writeFileSync(path.join(bad, 'result.json'), '{not json');
    expect(collectRuns(d)).toEqual({ runs: [], unreadable: ['t1/a1/attempt-1'] });
  });
  it('strips control characters from untrusted text', () => {
    const d = tmp();
    writeAttempt(d, 't1', 'a1', 1, { outcome: 'invalid', reason: 'contaminated', reasons: ['bad \u001b[31mred'] });
    expect(renderSummary(collectRuns(d).runs, null)).not.toContain('\u001b');
  });
});

describe('show', () => {
  const dir = tmp();
  const run = writeAttempt(dir, 't1', 'a1', 1, { outcome: 'fail', reason: 'regression', regression: { passed: false, expected: 2, failing: ['p::1'], missing: ['p::2'] } }, {
    'ticket.md': 'Slugs break on accents.\n',
    'agent.patch': 'diff --git a/src/a.js b/src/a.js\n+x \u001b[2Jevil\n',
    'reference.patch': 'diff --git a/src/a.js b/src/a.js\n+y\ndiff --git a/src/b.js b/src/b.js\n+z\n',
    'tests/target.json': JSON.stringify({ results: { 'f::x': 'pass' } }),
    'tests/regression.json': JSON.stringify({ results: { 'p::1': 'fail' } }),
    'transcript.jsonl': [JSON.stringify({ type: 'tool', name: 'Edit', input: { file: 'a.js' } }), '{"type":"tool","na', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { cmd: 'npm test' } }] } })].join('\n'),
  });
  const text = renderShow(run);
  it('has every section', () => {
    for (const h of ['Ticket', 'Files: agent vs reference', 'Agent diff', 'Reference diff', 'Tests', 'Models and cost', 'Agent action timeline', 'Flags'])
      expect(text).toContain('=== ' + h);
    expect(text).toContain('Verdict: fail (regression)');
    expect(text).toContain('Slugs break on accents.');
  });
  it('compares files and lists tests with missing ids', () => {
    expect(text).toContain('both: src/a.js');
    expect(text).toContain('reference only: src/b.js');
    expect(text).toMatch(/P2P\s+p::1\s+fail/);
    expect(text).toMatch(/P2P\s+p::2\s+missing/);
  });
  it('shows the timeline, skipping truncated lines, and removes escape sequences', () => {
    expect(text).toContain('1. tool Edit');
    expect(text).toContain('2. tool Bash');
    expect(text).not.toContain('\u001b');
  });
  it('timelineOf ignores garbage', () => {
    expect(timelineOf('nonsense\n[]\n42\n')).toEqual([]);
  });
});

describe('findLastRun', () => {
  it('returns the most recently written attempt', async () => {
    const root = tmp();
    const a = writeAttempt(path.join(root, 'run1'), 't', 'a', 1);
    await new Promise((r) => setTimeout(r, 20));
    const b = writeAttempt(path.join(root, 'run2'), 't', 'a', 1);
    expect(findLastRun(root)).toBe(b);
    expect(a).not.toBe(b);
    expect(findLastRun(path.join(root, 'none'))).toBeNull();
  });
});
