import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classify } from '../../src/outcome.js';
import { EvidenceWriter, assertResultsIgnored } from '../../src/evidence.js';
import { SecretRegistry } from '../../src/redact.js';
import { run, git } from '../../src/exec.js';
import { buildPatch, diffEntries, sanitize } from '../../src/patch.js';
import { prepareWorkspace } from '../../src/workspace.js';
import { checkEnvPolicy } from '../../src/env-policy.js';
import { TaskConfig } from '../../src/config/schema.js';
import { expandCommand } from '../../src/testrun.js';
import { parseGenericJson, parseJunit } from '../../src/tests-eval.js';
import { PINNED, obs } from '../helpers/obs.js';

const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
async function repoWith(files: Record<string, string>): Promise<{ dir: string; tree: string }> {
  const dir = tmp('pilot-rv-');
  await git(['init', '-q', '-b', 'main'], { cwd: dir });
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
  }
  await git(['add', '-A', '-f'], { cwd: dir });
  await git([...ID, 'commit', '-q', '-m', 'x'], { cwd: dir });
  const tree = (await git(['rev-parse', 'HEAD^{tree}'], { cwd: dir })).stdout.trim();
  return { dir, tree };
}

describe('review: model identity is exact', () => {
  it('a main-loop model that merely shares a prefix with the pinned one is invalid', () => {
    const o = obs({ mainLoop: { models: [PINNED + '-v2'], proof: 'complete' } });
    const c = classify({ agent: { timedOut: false, exitCode: 0 }, observation: o, pinnedModel: PINNED, tunnelToModelApi: true, contamination: [], grade: { noChanges: false, badPatch: false, target: { passed: true, loadError: false }, regression: { passed: true, failing: [], missing: [] } } });
    expect(c).toMatchObject({ outcome: 'invalid', reason: 'non_pinned_main_model' });
  });
});

describe('review: evidence writer', () => {
  const reg = () => {
    const r = new SecretRegistry();
    r.register('K', 'sk-test-0123456789abcdefXYZ');
    return r;
  };
  it('works with a relative results root', () => {
    const d = tmp('pilot-rel-');
    const prev = process.cwd();
    process.chdir(d);
    try {
      const w = new EvidenceWriter('results/run', reg());
      w.writeText('ticket.md', 'hello');
      expect(readFileSync(path.join(d, 'results/run/ticket.md'), 'utf8')).toBe('hello');
      expect(() => w.writeText('../escape', 'x')).toThrow(/escapes/);
    } finally {
      process.chdir(prev);
    }
  });
  it('refuses to write through a symbolic link', () => {
    const root = tmp('pilot-sl-');
    const outside = tmp('pilot-out-');
    symlinkSync(outside, path.join(root, 'linked'));
    symlinkSync(path.join(outside, 'target.txt'), path.join(root, 'file-link'));
    const w = new EvidenceWriter(root, reg());
    expect(() => w.writeText('linked/a.txt', 'x')).toThrow(/symbolic link/);
    expect(() => w.writeText('file-link', 'x')).toThrow(/symbolic link/);
  });
  it('the backstop finds a non-ASCII credential written as UTF-8 and does not follow links', () => {
    const root = tmp('pilot-bs-');
    const outside = tmp('pilot-out-');
    const secret = 'pässwörd-ключ-0123456789';
    const r = new SecretRegistry();
    r.register('U', secret);
    writeFileSync(path.join(root, 'x.bin'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(secret, 'utf8')]));
    writeFileSync(path.join(outside, 'o.txt'), secret);
    symlinkSync(outside, path.join(root, 'link'));
    const hits = new EvidenceWriter(root, r).backstopScan();
    expect(hits).toEqual([{ file: 'x.bin', secret: 'U' }]);
  });
  it('the results guard rejects a dotfile-only ignore and already-tracked evidence', async () => {
    const d = tmp('pilot-guard2-');
    await git(['init', '-q'], { cwd: d });
    writeFileSync(path.join(d, '.gitignore'), 'results/.*\n');
    await expect(assertResultsIgnored(path.join(d, 'results'))).rejects.toThrow(/not ignored/);
    const e = tmp('pilot-guard3-');
    await git(['init', '-q'], { cwd: e });
    mkdirSync(path.join(e, 'results'));
    writeFileSync(path.join(e, 'results/old.txt'), 'x');
    await git(['add', 'results/old.txt'], { cwd: e });
    writeFileSync(path.join(e, '.gitignore'), 'results/\n');
    await expect(assertResultsIgnored(path.join(e, 'results'))).rejects.toThrow(/tracked/);
  });
});

describe('review: exec', () => {
  it('a throwing output sink rejects the run instead of escaping the event listener', async () => {
    await expect(run('node', ['-e', "console.log('x'); setTimeout(()=>{}, 5000)"], { onStdout: () => { throw new Error('disk full'); } })).rejects.toThrow(/disk full/);
  });
  it('reports truncated output instead of silently dropping it', async () => {
    const r = await run('node', ['-e', "console.log('a'.repeat(5000))"], { maxBuffer: 100 });
    expect(r.truncated).toBe(true);
    expect((await run('node', ['-e', "console.log('a')"])).truncated).toBe(false);
  });
});

describe('review: exact patch membership', () => {
  it('a file replaced by a directory cannot pull a rejected child into the patch', async () => {
    const base = await repoWith({ 'a': 'plain file\n', 'src/ok.js': '1\n' });
    mkdirSync(path.join(base.dir, 'x'));
    await git(['rm', '-q', 'a'], { cwd: base.dir });
    mkdirSync(path.join(base.dir, 'a'));
    writeFileSync(path.join(base.dir, 'a/protected.json'), '{"evil":true}\n');
    writeFileSync(path.join(base.dir, 'src/ok.js'), '2\n');
    await git(['add', '-A'], { cwd: base.dir });
    const agentTree = (await git(['write-tree'], { cwd: base.dir })).stdout.trim();
    const entries = await diffEntries(base.dir, base.tree, agentTree);
    const san = sanitize(entries, { testGlobs: [], protectedGlobs: ['a/protected.json'] });
    expect(san.kept).toContain('a');
    expect(san.dropped.map((d) => d.path)).toContain('a/protected.json');
    const patch = await buildPatch(base.dir, base.tree, entries, san.kept);
    expect(patch).toContain('src/ok.js');
    expect(patch).not.toContain('protected.json');
    expect(patch).not.toContain('evil');
  });
});

describe('review: workspace is the exact tree', () => {
  it('export-ignore and export-subst do not change the base tree', async () => {
    const base = await repoWith({ '.gitattributes': 'secret.txt export-ignore\nversion.txt export-subst\n', 'secret.txt': 'kept\n', 'version.txt': '$Format:%H$\n', 'src/a.js': '1\n' });
    const ws = await prepareWorkspace(base.dir, 'HEAD', []);
    expect(ws.baseTree).toBe(base.tree);
    expect(readFileSync(path.join(ws.dir, 'secret.txt'), 'utf8')).toBe('kept\n');
    expect(readFileSync(path.join(ws.dir, 'version.txt'), 'utf8')).toBe('$Format:%H$\n');
  });
  it('a submodule gitlink stays in the workspace tree and the workspace is clean', async () => {
    const base = await repoWith({ 'src/a.js': '1\n' });
    const sha = '08ed8697864548b3cdb4b8decbf496bef47e1c82';
    await git(['update-index', '--add', '--cacheinfo', `160000,${sha},tests/sub`], { cwd: base.dir });
    await git([...ID, 'commit', '-q', '-m', 'sub'], { cwd: base.dir });
    const tree = (await git(['rev-parse', 'HEAD^{tree}'], { cwd: base.dir })).stdout.trim();
    const ws = await prepareWorkspace(base.dir, 'HEAD', []);
    expect(ws.baseTree).toBe(tree);
    expect((await git(['status', '--porcelain'], { cwd: ws.dir })).stdout.trim()).toBe('');
  });
  it('a tracked file that an ignore rule matches stays in the workspace tree', async () => {
    const base = await repoWith({ 'node_modules/v/x.js': '1\n', 'src/a.js': '2\n' });
    const ws = await prepareWorkspace(base.dir, 'HEAD', ['node_modules/']);
    expect(ws.baseTree).toBe(base.tree);
  });
});

describe('review: test result parsing', () => {
  const wrap = (body: string) => `<testsuites><testsuite name="s">${body}</testsuite></testsuites>`;
  it('rejects a truncated JUnit document and keeps none of its statuses', () => {
    const r = parseJunit('<testsuites><testsuite name="s"><testcase name="a" classname="t"/>', 'f.js');
    expect(r.parseError).toMatch(/incomplete/);
    expect(r.fileFailure).toBe(true);
    expect(r.tests.size).toBe(0);
  });
  it('reads single-quoted attributes', () => {
    const r = parseJunit(wrap("<testcase name='single' classname='test'/><testcase name='bad' classname='test'><failure message='x'/></testcase>"), 'f.js');
    expect(r.tests.get('f.js::single')).toBe('pass');
    expect(r.tests.get('f.js::bad')).toBe('fail');
  });
  it('a pass cannot erase a failure for a duplicate ID, in either order and either format', () => {
    for (const body of [
      '<testcase name="d" classname="test"><failure message="x"/></testcase><testcase name="d" classname="test"/>',
      '<testcase name="d" classname="test"/><testcase name="d" classname="test"><failure message="x"/></testcase>',
    ]) expect(parseJunit(wrap(body), 'f.js').tests.get('f.js::d')).toBe('fail');
    for (const arr of [[{ id: 'd', status: 'fail' }, { id: 'd', status: 'pass' }], [{ id: 'd', status: 'pass' }, { id: 'd', status: 'fail' }]]) {
      expect(parseGenericJson(JSON.stringify(arr), 'f.js').tests.get('f.js::d')).toBe('fail');
    }
  });
  it('a pass followed by a bad record yields no statuses at all', () => {
    const r = parseGenericJson('[{"id":"a","status":"pass"}, null]', 'f.js');
    expect(r.parseError).toBeDefined();
    expect(r.tests.size).toBe(0);
    expect(r.fileFailure).toBe(true);
  });
});

describe('review: command expansion', () => {
  it('interpolates only the template placeholders, once', () => {
    expect(expandCommand('run {file} > {result}', 'a$&b.js', '/tmp/r')).toBe("run 'a$&b.js' > /tmp/r");
    expect(expandCommand('run {file} {result}', '{result}.js', '/tmp/r')).toBe("run '{result}.js' /tmp/r");
  });
  it('the config rejects the unsupported {files} placeholder', () => {
    const base = { id: 't', repo: '.', baseCommit: 'abcdef1', fixCommit: 'abcdef2', fixMergedAt: '2026-01-01', ticket: 't.md', image: { base: 'x' } };
    const tests = { baseFiles: ['a'], targetFiles: ['a'], format: 'junit' as const };
    expect(TaskConfig.safeParse({ ...base, tests: { ...tests, command: 'node --test {files}' } }).success).toBe(false);
    expect(TaskConfig.safeParse({ ...base, tests: { ...tests, command: 'node --test {file}' } }).success).toBe(true);
  });
});

describe('review: environment policy covers the image', () => {
  it('a real run fails closed when the task image sets FACTORY_API_BASE_URL', () => {
    const p = checkEnvPolicy({ mode: 'real', specEnv: {}, secretEnv: [], hostEnv: {}, imageEnv: ['PATH', 'FACTORY_API_BASE_URL'] });
    expect(p.join(' ')).toMatch(/FACTORY_API_BASE_URL.*image environment/);
    expect(checkEnvPolicy({ mode: 'smoke', specEnv: {}, secretEnv: [], hostEnv: {}, imageEnv: ['FACTORY_API_BASE_URL'] })).toEqual([]);
  });
});
