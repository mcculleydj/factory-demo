import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EvidenceWriter, assertResultsIgnored } from '../../src/evidence.js';
import { git } from '../../src/exec.js';
import { SecretRegistry } from '../../src/redact.js';

const KEY = 'sk-test-0123456789abcdefXYZ';

describe('results guard', () => {
  it('refuses results inside a git repo that does not ignore them', async () => {
    const d = mkdtempSync(path.join(tmpdir(), 'pilot-guard-'));
    await git(['init', '-q'], { cwd: d });
    await expect(assertResultsIgnored(path.join(d, 'results'))).rejects.toThrow(/not ignored/);
  });
  it('allows results once they are ignored', async () => {
    const d = mkdtempSync(path.join(tmpdir(), 'pilot-guard-'));
    await git(['init', '-q'], { cwd: d });
    writeFileSync(path.join(d, '.gitignore'), 'results/\n');
    await expect(assertResultsIgnored(path.join(d, 'results'))).resolves.toBeUndefined();
  });
  it('allows results outside any git repo', async () => {
    const d = mkdtempSync(path.join(tmpdir(), 'pilot-guard-'));
    await expect(assertResultsIgnored(path.join(d, 'results'))).resolves.toBeUndefined();
  });
});

describe('EvidenceWriter', () => {
  const make = () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pilot-ev-'));
    const reg = new SecretRegistry();
    reg.register('API_KEY', KEY);
    return { root, w: new EvidenceWriter(root, reg) };
  };
  it('redacts what it writes and reports the change', () => {
    const { root, w } = make();
    expect(w.writeText('a/b.txt', 'key=' + KEY)).toBe(true);
    expect(readFileSync(path.join(root, 'a/b.txt'), 'utf8')).not.toContain(KEY);
    expect(w.writeText('c.txt', 'clean')).toBe(false);
  });
  it('refuses paths that escape the results directory', () => {
    const { w } = make();
    expect(() => w.writeText('../x', 'y')).toThrow(/escapes/);
  });
  it('redacts streams across chunks', () => {
    const { root, w } = make();
    const s = w.appendStream('t.log');
    s.write('hello ' + KEY.slice(0, 9));
    s.write(KEY.slice(9) + ' bye');
    s.end();
    const out = readFileSync(path.join(root, 't.log'), 'utf8');
    expect(out).not.toContain(KEY.slice(3));
    expect(out).toContain('bye');
  });
  it('backstop finds a secret that bypassed the writer and scrubs it', () => {
    const { root, w } = make();
    mkdirSync(path.join(root, 'x'));
    writeFileSync(path.join(root, 'x/raw.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(KEY)]));
    expect(w.backstopScan()).toEqual([{ file: path.join('x', 'raw.bin'), secret: 'API_KEY' }]);
    w.scrubFile('x/raw.bin');
    expect(w.backstopScan()).toEqual([]);
  });
});
