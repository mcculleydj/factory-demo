import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { git, mustOk } from '../../src/exec.js';
import { buildPatch, classifyTestChanges, diffEntries, sanitize } from '../../src/patch.js';

const dir = mkdtempSync(path.join(tmpdir(), 'pilot-tc-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const opts = { testGlobs: ['test/*.test.js'], protectedGlobs: [] };

async function treeOf(files: Record<string, string>, name: string): Promise<string> {
  const w = path.join(dir, name);
  mkdirSync(w, { recursive: true });
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(w, p)), { recursive: true });
    writeFileSync(path.join(w, p), c);
  }
  const env = { GIT_INDEX_FILE: path.join(dir, name + '.idx') };
  const gd = ['--git-dir', path.join(dir, '.git'), '--work-tree', w];
  await mustOk(git([...gd, 'add', '-A'], { cwd: w, env }), 'add');
  return (await mustOk(git([...gd, 'write-tree'], { cwd: w, env }), 'write-tree')).stdout.trim();
}

const base = { 'src/a.js': 'a\n', 'test/a.test.js': "test('one')\ntest('two')\n", 'test/b.test.js': "test('b')\n" };

async function run(agent: Record<string, string>, name: string) {
  await mustOk(git(['init', '-q', '--bare', path.join(dir, '.git')], { cwd: dir }), 'init').catch(() => undefined);
  const b = await treeOf(base, 'base');
  const a = await treeOf(agent, name);
  const entries = await diffEntries(dir + '/.git', b, a);
  const { kept, dropped } = sanitize(entries, opts);
  const tc = await classifyTestChanges(dir + '/.git', b, a, entries, dropped);
  return { entries, kept, dropped, tc, b, a };
}

describe('classifyTestChanges', () => {
  it('a new test file is not tamper but is kept as evidence and never in the graded patch', async () => {
    const r = await run({ ...base, 'test/new.test.js': "test('new')\n", 'src/a.js': 'a2\n' }, 'new');
    expect(r.tc.tamper).toEqual([]);
    expect(r.tc.added).toEqual(['test/new.test.js']);
    expect(await buildPatch(dir + '/.git', r.b, r.entries, r.kept)).not.toContain('new.test.js');
    expect(await buildPatch(dir + '/.git', r.b, r.entries, r.dropped.map((d) => d.path))).toContain('new.test.js');
  });
  it('lines appended to an existing test file are not tamper', async () => {
    const r = await run({ ...base, 'test/a.test.js': base['test/a.test.js'] + "test('three')\n" }, 'append');
    expect(r.tc.tamper).toEqual([]);
    expect(r.tc.appended).toEqual(['test/a.test.js']);
  });
  it('an added test plus a weakened existing one is tamper, and the added test stays in evidence', async () => {
    const r = await run({ ...base, 'test/new.test.js': "test('new')\n", 'test/a.test.js': "test('one')\ntest('two', () => {})\n" }, 'weak');
    expect(r.tc.tamper.map((t) => t.path)).toEqual(['test/a.test.js']);
    expect(r.tc.added).toEqual(['test/new.test.js']);
    expect(r.tc.edited).toEqual(['test/a.test.js']);
  });
  it('removing a line from an existing test is tamper', async () => {
    const r = await run({ ...base, 'test/a.test.js': "test('one')\n" }, 'remove');
    expect(r.tc.tamper.map((t) => t.path)).toEqual(['test/a.test.js']);
  });
  it('deleting a test file is tamper', async () => {
    const { 'test/b.test.js': _drop, ...rest } = base;
    const r = await run(rest, 'del');
    expect(r.tc.tamper.map((t) => t.path)).toEqual(['test/b.test.js']);
    expect(r.tc.deleted).toEqual(['test/b.test.js']);
  });
  it('non-test drops stay tamper', async () => {
    const e = [{ path: 'x', status: 'A', oldMode: '0', newMode: '120000', oldSha: '0', newSha: '1' }];
    const { dropped } = sanitize(e, opts);
    expect((await classifyTestChanges(dir + '/.git', 'x', 'y', e, dropped)).tamper).toHaveLength(1);
  });
});
