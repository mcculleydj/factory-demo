import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { docker, git, mustOk } from '../../src/exec.js';
import { imageId } from '../../src/image.js';

export type Variant = 'default' | 'network-test' | 'dep-change' | 'behavior-change' | 'flaky' | 'exit-code' | 'ticket-url' | 'deleted-test' | 'dockerignore' | 'late-network';

export interface Fixture {
  repo: string;
  dir: string;
  baseCommit: string;
  fixCommit: string;
  laterCommit: string;
  taskConfigPath: string;
  ticketPath: string;
  /** Files the "fix" consists of, as the reference solution (used by the fake agent). */
  fixFiles: Record<string, string>;
}

export const FIXTURE_BASE_IMAGE = 'pilot-fixture-base:1';

/** Node plus git and curl. Built once; this is the only step that needs the network. */
export async function ensureFixtureBase(): Promise<string> {
  if (await imageId(FIXTURE_BASE_IMAGE)) return FIXTURE_BASE_IMAGE;
  const dir = mkdtempSync(path.join(tmpdir(), 'pilot-fixbase-'));
  writeFileSync(
    path.join(dir, 'Dockerfile'),
    'FROM node:22-bookworm-slim\nRUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates && rm -rf /var/lib/apt/lists/*\n',
  );
  await mustOk(docker(['build', '-q', '-t', FIXTURE_BASE_IMAGE, dir], { timeoutMs: 600_000 }), 'build fixture base image');
  return FIXTURE_BASE_IMAGE;
}

const slugBase = `export function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}
`;
const slugFixed = `import { trimDashes } from './trim.js';

export function slugify(s) {
  return trimDashes(s.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
}
`;
const trim = `export function trimDashes(s) {
  return s.replace(/^-+|-+$/g, '');
}
`;
const util = `export const add = (a, b) => a + b;
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const capitalize = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
`;

const header = `import { test } from 'node:test';
import assert from 'node:assert/strict';
`;

function utilTests(): string {
  let s = header + `import { add, clamp, capitalize } from '../src/util.js';\n`;
  for (let i = 0; i < 17; i++) s += `test('add ${i}', () => assert.equal(add(${i}, ${i}), ${i * 2}));\n`;
  s += `test('clamp below', () => assert.equal(clamp(-5, 0, 10), 0));\n`;
  s += `test('clamp above', () => assert.equal(clamp(50, 0, 10), 10));\n`;
  s += `test('capitalize', () => assert.equal(capitalize('abc'), 'Abc'));\n`;
  return s;
}

const slugTestsBase = `${header}import { slugify } from '../src/slug.js';
test('lowercases', () => assert.equal(slugify('ABC'), 'abc'));
test('replaces spaces', () => assert.equal(slugify('a b'), 'a-b'));
test('collapses runs', () => assert.equal(slugify('a   b'), 'a-b'));
`;

function slugTestsFix(): string {
  let s = `${header}import { slugify } from '../src/slug.js';\nimport { trimDashes } from '../src/trim.js';\n`;
  s += `test('lowercases', () => assert.equal(slugify('ABC'), 'abc'));\n`;
  s += `test('replaces spaces', () => assert.equal(slugify('a b'), 'a-b'));\n`;
  s += `test('collapses runs', () => assert.equal(slugify('a   b'), 'a-b'));\n`;
  s += `test('no leading dash', () => assert.equal(slugify('  hello'), 'hello'));\n`;
  s += `test('no trailing dash', () => assert.equal(slugify('hello  '), 'hello'));\n`;
  for (let i = 0; i < 15; i++) s += `test('trimDashes ${i}', () => assert.equal(trimDashes('-'.repeat(${i + 1}) + 'x' + '-'.repeat(${i + 1})), 'x'));\n`;
  return s;
}

const ticket = `slugify returns strings that start or end with a dash when the input starts or ends with spaces or punctuation.

For example slugify("  Hello World  ") gives "-hello-world-" but should give "hello-world".
`;

async function commit(repo: string, msg: string, date: string): Promise<string> {
  await mustOk(git(['add', '-A', '-f'], { cwd: repo }), 'git add');
  await mustOk(git(['-c', 'user.name=dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', msg], { cwd: repo, env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }), 'git commit');
  return (await mustOk(git(['rev-parse', 'HEAD'], { cwd: repo }), 'rev-parse')).stdout.trim();
}

function write(repo: string, files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    writeFileSync(path.join(repo, p), c);
  }
}

export async function buildFixture(opts: { variant?: Variant; baseImage: string; maxPatchBytes?: number }): Promise<Fixture> {
  const variant = opts.variant ?? 'default';
  const dir = mkdtempSync(path.join(tmpdir(), 'pilot-fixture-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo);
  await mustOk(git(['init', '-q', '-b', 'main'], { cwd: repo }), 'git init');

  const baseFiles: Record<string, string> = {
    'package.json': '{"name":"fixture","type":"module"}\n',
    'tests.config.json': '{"runner":"node --test"}\n',
    'src/slug.js': slugBase,
    'src/util.js': util,
    'test/slug.test.js': slugTestsBase,
    'test/util.test.js': utilTests(),
    // Tracked although the image's ignore rules match it: extraction must not report it as deleted.
    'node_modules/vendored/index.js': 'export const v = 1;\n',
  };
  if (variant === 'deleted-test') {
    baseFiles['test/old.test.js'] = `${header}import { slugify } from '../src/slug.js';\ntest('old check', () => assert.equal(slugify('  x'), 'x'));\n`;
  }
  if (variant === 'dockerignore') baseFiles['.dockerignore'] = '.git\ntest\nsrc\n';
  if (variant === 'network-test') {
    baseFiles['test/net.test.js'] = `${header}import net from 'node:net';
test('reaches the internet', async () => {
  await new Promise((resolve, reject) => {
    const s = net.connect(443, '93.184.216.34', resolve);
    s.setTimeout(3000, () => reject(new Error('ETIMEDOUT')));
    s.on('error', reject);
  });
});
`;
  }
  if (variant === 'flaky') {
    baseFiles['test/flaky.test.js'] = `${header}import fs from 'node:fs';
test('flips every run', () => {
  const f = '/tmp/pilot-flaky-counter';
  const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;
  fs.writeFileSync(f, String(n + 1));
  assert.equal(n % 2, 0);
});
`;
  }
  if (variant === 'dep-change') baseFiles['package-lock.json'] = '{"lockfileVersion":3,"packages":{}}\n';
  write(repo, baseFiles);
  const baseCommit = await commit(repo, 'base', '2026-01-01T00:00:00Z');

  const fixFiles: Record<string, string> = { 'src/slug.js': slugFixed, 'src/trim.js': trim };
  const fixTests: Record<string, string> = { 'test/slug.test.js': slugTestsFix() };
  if (variant === 'late-network') {
    // Exists only in the fix tree, so only variants B and D ever run it.
    fixTests['test/late-net.test.js'] = `${header}import net from 'node:net';
test('reaches the internet', async () => {
  await new Promise((resolve, reject) => {
    const s = net.connect(443, '93.184.216.34', resolve);
    s.setTimeout(3000, () => reject(new Error('ETIMEDOUT')));
    s.on('error', reject);
  });
});
`;
  }
  if (variant === 'behavior-change') {
    fixFiles['src/util.js'] = util.replace('Math.min(hi, Math.max(lo, n))', 'Math.min(hi - 1, Math.max(lo, n))');
    fixTests['test/util.test.js'] = utilTests().replace("assert.equal(clamp(50, 0, 10), 10)", "assert.equal(clamp(50, 0, 10), 9)");
  }
  if (variant === 'dep-change') fixFiles['package-lock.json'] = '{"lockfileVersion":3,"packages":{"x":{}}}\n';
  write(repo, { ...fixFiles, ...fixTests });
  if (variant === 'deleted-test') rmSync(path.join(repo, 'test/old.test.js'));
  const fixCommit = await commit(repo, 'fix slugify', '2026-03-01T00:00:00Z');

  write(repo, { 'src/util.js': (fixFiles['src/util.js'] ?? util) + '// later\n' });
  const laterCommit = await commit(repo, 'later', '2026-03-05T00:00:00Z');

  const ticketPath = path.join(dir, 'ticket.md');
  writeFileSync(ticketPath, variant === 'ticket-url' ? ticket + '\nSee https://github.com/example/lib/issues/12\n' : ticket);
  const exit = variant === 'exit-code';
  const config = {
    id: 'fix1',
    repo: 'repo',
    baseCommit,
    fixCommit,
    fixMergedAt: '2026-03-01',
    ticket: 'ticket.md',
    image: { base: opts.baseImage, setup: 'true', user: 'node' },
    tests: {
      baseFiles: ['test/*.test.js'],
      targetFiles: ['test/*.test.js'],
      command: exit ? 'node --test {file}' : 'node --test --test-reporter=junit --test-reporter-destination={result} {file}',
      format: exit ? 'exit-code' : 'junit',
      timeoutSec: 20,
    },
    protectedPaths: ['tests.config.json'],
    timeoutSec: 30,
    maxPatchBytes: opts.maxPatchBytes ?? 100_000,
  };
  const taskConfigPath = path.join(dir, 'task.json');
  writeFileSync(taskConfigPath, JSON.stringify(config, null, 2));
  return { repo, dir, baseCommit, fixCommit, laterCommit, taskConfigPath, ticketPath, fixFiles };
}
