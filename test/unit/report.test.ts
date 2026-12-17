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

describe('summary.md: no model response', () => {
  const dir = tmp();
  writeAttempt(dir, 't1', 'a1', 1, { outcome: 'pass' });
  writeAttempt(dir, 't1', 'a1', 2, { outcome: 'harness_error', reason: 'no_model_response', reasons: ['the agent never got a model response (model_provider_unreachable, zero tokens used); the proxy denied prem.factory.ai:443'], target: null, regression: null });
  const text = writeReport(dir, meta);
  it('shows the cause and keeps the run out of the pass-rate denominator', () => {
    expect(text).toContain('t1 / a1 attempt 2: harness_error (no_model_response): the agent never got a model response (model_provider_unreachable, zero tokens used); the proxy denied prem.factory.ai:443');
    expect(text).toContain('| a1 | 1 | 0 | 0 | 1 | 1/1 |');
  });
});

describe('timing, calls and tokens columns', () => {
  const dir = tmp();
  writeAttempt(dir, 't1', 'a1', 1, { agentMs: 67_800, gradingMs: 5_000, seen: [{ id: 'm1', role: 'main', inputTokens: 100, outputTokens: 20, calls: 7 }], agentWroteTests: true });
  writeAttempt(dir, 't1', 'a2', 1, { agentMs: 58_500, gradingMs: 23_400, seen: [{ id: 'm1', role: 'main', inputTokens: null, outputTokens: null }], agentWroteTests: false });
  writeAttempt(dir, 't1', 'a2', 2, { seen: [{ id: 'm1', role: 'main', inputTokens: 5, outputTokens: 5, calls: 2 }, { id: 'm2', role: 'auxiliary', inputTokens: null, outputTokens: null, calls: null }] });
  const text = writeReport(dir, meta);
  const row = (a: string) => text.split('\n').find((l) => l.startsWith(`| t1 | ${a} |`))!.split('|').map((c) => c.trim());
  const header = text.split('\n').find((l) => l.startsWith('| Task |'))!.split('|').map((c) => c.trim());
  const col = (a: string, h: string) => row(a)[header.indexOf(h)];
  it('has separate agent and grading time columns and no combined wall column', () => {
    expect(header).toContain('Agent (s)');
    expect(header).toContain('Grading (s)');
    expect(header).not.toContain('Wall (s)');
    expect(col('a1', 'Agent (s)')).toBe('67.8');
    expect(col('a1', 'Grading (s)')).toBe('5');
    expect(col('a2', 'Agent (s)')).toBe('58.5, 4');
    expect(col('a2', 'Grading (s)')).toBe('23.4, 1');
  });
  it('shows calls and tokens, and unreported (never 0) when an agent gave none', () => {
    expect(col('a1', 'Calls')).toBe('7');
    expect(col('a1', 'Tokens (in+out)')).toBe('120');
    expect(col('a2', 'Calls')).toBe('unreported, >= 2');
    expect(col('a2', 'Tokens (in+out)')).toBe('unreported, >= 10');
    expect(col('a1', 'Agent tests')).toBe('yes');
    expect(col('a2', 'Agent tests')).toBe('no, -');
  });
  it('show prints agent and grading time, calls, tokens and the agent tests', () => {
    const d = writeAttempt(tmp(), 't1', 'a1', 1, { agentMs: 12_000, gradingMs: 3_000, seen: [{ id: 'm1', role: 'main', inputTokens: 1, outputTokens: 2, calls: 4 }], agentWroteTests: true, agentTests: { added: ['test/n.test.js'] } }, { 'ticket.md': 't' });
    const s = renderShow(d);
    expect(s).toContain('agent time: 12s');
    expect(s).toContain('grading time: 3s');
    expect(s).toContain('model calls: 4');
    expect(s).toContain('tokens (in+out): 3');
    expect(s).toContain('wrote tests: yes');
    expect(s).toContain('new test files: test/n.test.js');
    const none = renderShow(writeAttempt(tmp(), 't1', 'a1', 1, { seen: [{ id: 'm1', role: 'main' }] }, { 'ticket.md': 't' }));
    expect(none).toContain('model calls: unreported');
    expect(none).toContain('tokens (in+out): unreported');
  });
});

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
    expect(text).toMatch(/\| t1 \| a1 \|.*\| 4\.5 credits \|/);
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

describe('cost reporting', () => {
  const row = (runs: ReturnType<typeof collectRuns>['runs']) => renderTable(runs, null).split('\n')[2]!;
  it('carries claude cost as a labelled USD estimate, never as credits', () => {
    const d = tmp();
    writeAttempt(d, 't1', 'c1', 1, { adapter: 'claude', seen: [{ id: 'm', role: 'main', costUsd: 0.25 }, { id: 'aux', role: 'auxiliary', costUsd: 0.05 }] });
    const line = row(collectRuns(d).runs);
    expect(line).toContain('$0.3 (CLI estimate)');
    expect(line).not.toContain('credits');
  });
  it('reports droid in credits', () => {
    const d = tmp();
    writeAttempt(d, 't1', 'd1', 1, { adapter: 'droid', seen: [{ id: 'm', role: 'main', credits: 2 }] });
    expect(row(collectRuns(d).runs)).toContain('2 credits');
  });
  it('marks a sum incomplete when any attempt did not report, and never shows it as a total', () => {
    for (const [adapter, field, shown] of [['claude', 'costUsd', '>= $1 (CLI estimate) (incomplete: 2/3 attempts reported)'], ['droid', 'credits', '>= 1 credits (incomplete: 2/3 attempts reported)']] as const) {
      const d = tmp();
      writeAttempt(d, 't1', 'a', 1, { adapter, seen: [{ id: 'm', role: 'main', [field]: 0.5 }] });
      writeAttempt(d, 't1', 'a', 2, { adapter, seen: [{ id: 'm', role: 'main', [field]: null }] });
      writeAttempt(d, 't1', 'a', 3, { adapter, seen: [{ id: 'm', role: 'main', [field]: 0.5 }] });
      const runs = collectRuns(d).runs;
      expect(row(runs)).toContain(shown);
      expect(renderSummary(runs, null)).toContain(shown);
    }
  });
  it('treats a run where only some models reported as incomplete, and all-missing as n/a', () => {
    const d = tmp();
    writeAttempt(d, 't1', 'a', 1, { adapter: 'claude', seen: [{ id: 'm', role: 'main', costUsd: 1 }, { id: 'x', role: 'auxiliary', costUsd: null }] });
    expect(row(collectRuns(d).runs)).toContain('>= $1 (CLI estimate) (incomplete: 0/1 attempts reported)');
    const e = tmp();
    writeAttempt(e, 't1', 'a', 1, { adapter: 'claude', seen: [{ id: 'm', role: 'main', costUsd: null }] });
    expect(row(collectRuns(e).runs)).toContain('n/a');
  });
  it('show prints the cost in the agent unit', () => {
    const d = tmp();
    const run = writeAttempt(d, 't1', 'c1', 1, { adapter: 'claude', seen: [{ id: 'm', role: 'main', costUsd: 0.25 }] });
    expect(renderShow(run)).toContain('total cost: $0.25 (CLI estimate)');
  });
});

describe('show strips control characters from every agent-derived field', () => {
  it('gradedAt and the model role', () => {
    const d = tmp();
    const run = writeAttempt(d, 't1', 'a1', 1, { gradedAt: '2026-01-01\u001b[31mT', seen: [{ id: 'm', role: 'ma\u001b]0;pwn\u0007in' }] });
    const text = renderShow(run);
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(text).toContain('Graded at 2026-01-01?[31mT');
    expect(text).toContain('[ma?]0;pwn?in]');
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
