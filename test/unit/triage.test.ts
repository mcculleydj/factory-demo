import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TaskConfig, isRealIsoDate } from '../../src/config/schema.js';
import { performsFetch, detectContamination } from '../../src/contamination.js';
import { git } from '../../src/exec.js';
import { matchesAny } from '../../src/glob.js';
import { fileOfId } from '../../src/testrun.js';
import { parseJunit, testId } from '../../src/tests-eval.js';
import { lintTicket } from '../../src/ticket-lint.js';
import { stageFixTests, validateTask } from '../../src/validate.js';
import { obs } from '../helpers/obs.js';

describe('triage: protected paths and newlines', () => {
  it('a directory glob also matches paths that contain a newline', () => {
    expect(matchesAny('secrets/a\nb.txt', ['secrets/'])).toBe(true);
    expect(matchesAny('src/x\ny/z.js', ['src/**'])).toBe(true);
    expect(matchesAny('a\nb/config.json', ['**/config.json'])).toBe(true);
    expect(matchesAny('other/a.txt', ['secrets/'])).toBe(false);
  });
});

describe('triage: staged fix tests are exact', () => {
  it('keeps binary bytes and the executable bit', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pilot-tr-'));
    await git(['init', '-q', '-b', 'main'], { cwd: dir });
    const bin = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x0d, 0x0a, 0x01]);
    mkdirSync(path.join(dir, 'test'));
    writeFileSync(path.join(dir, 'test/blob.bin'), bin);
    writeFileSync(path.join(dir, 'test/run.sh'), '#!/bin/sh\necho hi\n');
    chmodSync(path.join(dir, 'test/run.sh'), 0o755);
    writeFileSync(path.join(dir, 'test/plain.txt'), 'x\n');
    await git(['add', '-A'], { cwd: dir });
    await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'c'], { cwd: dir });
    const staged = await stageFixTests(dir, 'HEAD', ['test/blob.bin', 'test/run.sh']);
    expect(readFileSync(path.join(staged, 'test/blob.bin')).equals(bin)).toBe(true);
    expect(statSync(path.join(staged, 'test/run.sh')).mode & 0o111).not.toBe(0);
    expect(statSync(path.join(staged, 'test/blob.bin')).mode & 0o111).toBe(0);
    expect(() => statSync(path.join(staged, 'test/plain.txt'))).toThrow();
  });
});

describe('triage: repeat count', () => {
  it('validation refuses a repeat count that cannot detect flakiness', async () => {
    for (const repeats of [0, 1, -3, 2.5, Number.NaN, 1000]) {
      const v = await validateTask({} as never, { repeats, write: false });
      expect(v.eligible, String(repeats)).toBe(false);
      expect(v.problems.join(' ')).toMatch(/repeats must be an integer/);
    }
  });
});

describe('triage: test IDs with a separator in the file name', () => {
  it('round-trips the file part', () => {
    const id = testId('test/a::b.test.js', 'case::one');
    expect(fileOfId(id)).toBe('test/a::b.test.js');
    expect(fileOfId(testId('t/100%.js', 'x'))).toBe('t/100%.js');
    expect(fileOfId(testId('t/plain.js', 'a::b'))).toBe('t/plain.js');
  });
  it('a parsed report attributes the test to the right file', () => {
    const xml = "<testsuites><testsuite name='s'><testcase name='works' classname='s'/></testsuite></testsuites>";
    const ids = [...parseJunit(xml, 'x::y.js').tests.keys()];
    expect(ids).toHaveLength(1);
    expect(fileOfId(ids[0]!)).toBe('x::y.js');
  });
});

describe('triage: help output is not a fetch', () => {
  it('curl --help with a URL argument sends nothing', () => {
    expect(performsFetch('curl --help https://example.org/docs')).toBe(false);
    expect(performsFetch('wget --version https://example.org')).toBe(false);
    expect(performsFetch('curl -s https://example.org/x')).toBe(true);
    expect(performsFetch('curl --help; curl -s https://example.org/x')).toBe(true);
  });
  it('a clean run with help output is not contaminated', () => {
    const ev = { name: 'Bash', input: { command: 'curl --help https://example.org' }, output: 'Usage: curl [options...] <url>', isError: false };
    const r = detectContamination({ observation: obs({ toolEvents: [ev] }), proxyLog: [], allowedHosts: ['model.test'], upstreamIds: [], attachedNetworks: ['n'], expectedNetworks: ['n'] });
    expect(r).toEqual([]);
  });
});

describe('triage: dates', () => {
  it('rejects impossible and free-form dates', () => {
    for (const bad of ['2026-02-31', '2026-13-01', '2026-00-10', '2025-02-29', 'Jan 5 2026', '2026-03-01T10:00:00', '2026-03-01T25:00:00Z', '']) {
      expect(isRealIsoDate(bad), bad).toBe(false);
    }
    for (const ok of ['2026-03-01', '2024-02-29', '2026-03-01T10:00:00Z', '2026-03-01T10:00:00.5+02:00']) expect(isRealIsoDate(ok), ok).toBe(true);
  });
  it('the task schema applies it to fixMergedAt', () => {
    const base = { id: 't', repo: '.', baseCommit: 'abcdef1', fixCommit: 'abcdef2', ticket: 't.md', image: { base: 'x' }, tests: { baseFiles: ['a'], targetFiles: ['a'], command: 'x {file}', format: 'junit' } };
    expect(TaskConfig.safeParse({ ...base, fixMergedAt: '2026-02-31' }).success).toBe(false);
    expect(TaskConfig.safeParse({ ...base, fixMergedAt: '2026-03-01' }).success).toBe(true);
  });
});

describe('triage: ticket lint', () => {
  const rules = (t: string) => lintTicket(t).map((v) => v.rule);
  it('flags identifiers that name the fix without a digit-and-letter mix', () => {
    expect(rules('the full hash 1234567890123456789012345678901234567890 was bad')).toEqual(['commit-sha']);
    expect(rules('the full hash abcdefabcdefabcdefabcdefabcdefabcdefabcd was bad')).toEqual(['commit-sha']);
    expect(rules('regressed in commit 1234567')).toEqual(['commit-sha']);
    expect(rules('fixed in deadbeef')).toEqual(['commit-sha']);
    expect(rules('see GH-4321')).toEqual(['issue-ref']);
    expect(rules('duplicate of PR 88')).toEqual(['issue-ref']);
    expect(rules('see github.com/example/lib/pull/9')).toContain('url');
  });
  it('still accepts ordinary prose and numbers', () => {
    expect(lintTicket('defaced a decade of deadbeef-free code 1234567; the PR template is long; issue tracking is slow')).toEqual([]);
  });
});
