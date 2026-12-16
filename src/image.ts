import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TaskConfig } from './config/schema.js';
import { docker, git, mustOk } from './exec.js';
import { matchesAny } from './glob.js';
import { sha256 } from './util.js';
import { prepareWorkspace, resolveCommit } from './workspace.js';

export interface TaskImage {
  tag: string;
  baseTree: string;
  baseCommit: string;
}

export const homeOf = (task: Pick<TaskConfig, 'image'>): string => `/home/${task.image.user}`;

export async function imageId(ref: string): Promise<string | null> {
  const r = await docker(['image', 'inspect', '--format', '{{.Id}}', ref]);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function lockfileContents(repo: string, commit: string, patterns: readonly string[]): Promise<string> {
  const ls = await mustOk(git(['ls-tree', '-r', '--name-only', commit], { cwd: repo }), 'git ls-tree');
  const files = ls.stdout.split('\n').filter((f) => f && matchesAny(f, patterns));
  const parts: string[] = [];
  for (const f of files.sort()) {
    const blob = await mustOk(git(['rev-parse', `${commit}:${f}`], { cwd: repo }), 'rev-parse blob');
    parts.push(f + ':' + blob.stdout.trim());
  }
  return parts.join('\n');
}

/** Tag = hash of everything that decides the image content, so a changed input builds a new image. */
export async function computeImageTag(task: Pick<TaskConfig, 'id' | 'image'>, repo: string, baseCommit: string): Promise<string> {
  const commit = await resolveCommit(repo, baseCommit);
  const baseId = await imageId(task.image.base);
  if (!baseId) throw new Error(`base image ${task.image.base} is not available locally; pull it first`);
  const lock = await lockfileContents(repo, commit, task.image.dependencyFiles);
  const h = sha256(JSON.stringify([commit, task.image.setup, task.image.user, task.image.ignore, baseId, lock]));
  return `pilot-task-${task.id.toLowerCase()}:${h.slice(0, 16)}`;
}

export function dockerfileFor(task: Pick<TaskConfig, 'image'>, baseTree: string): string {
  const u = task.image.user;
  return [
    `FROM ${task.image.base}`,
    'USER root',
    `RUN mkdir -p /work && chown ${u} /work`,
    `COPY --chown=${u} . /work/`,
    'WORKDIR /work',
    `USER ${u}`,
    `RUN ${task.image.setup}`,
    `LABEL pilot.baseTree=${baseTree}`,
    '',
  ].join('\n');
}

/**
 * The only step that may use the network (setup typically installs dependencies).
 * The build context holds the base tree only: no fix, no team tests from later, no history.
 */
export async function buildTaskImage(task: TaskConfig, repo: string, opts: { force?: boolean } = {}): Promise<TaskImage> {
  const tag = await computeImageTag(task, repo, task.baseCommit);
  const ws = await prepareWorkspace(repo, task.baseCommit, task.image.ignore);
  try {
    if (opts.force || !(await imageId(tag))) {
      const df = path.join(mkdtempSync(path.join(tmpdir(), 'pilot-df-')), 'Dockerfile');
      writeFileSync(df, dockerfileFor(task, ws.baseTree));
      // The repository's own .dockerignore is task data, not build policy. A Dockerfile-specific ignore file takes precedence over it.
      writeFileSync(df + '.dockerignore', '');
      const r = await docker(['build', '-q', '-t', tag, '-f', df, ws.dir], { timeoutMs: 30 * 60_000 });
      rmSync(path.dirname(df), { recursive: true, force: true });
      if (r.code !== 0) throw new Error(`image build failed: ${(r.stderr || r.stdout).slice(-1500)}`);
    }
    return { tag, baseTree: ws.baseTree, baseCommit: ws.commit };
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}

export async function labelOf(tag: string, label: string): Promise<string | null> {
  const r = await docker(['image', 'inspect', '--format', `{{index .Config.Labels "${label}"}}`, tag]);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

export async function imageEnvNames(tag: string): Promise<string[]> {
  const r = await docker(['image', 'inspect', '--format', '{{json .Config.Env}}', tag]);
  if (r.code !== 0) return [];
  return (JSON.parse(r.stdout.trim()) as string[]).map((e) => e.split('=')[0]!);
}

export const readText = (p: string): string => readFileSync(p, 'utf8');
