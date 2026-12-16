import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeAdapter } from '../../src/agents/fake.js';
import type { Capabilities } from '../../src/agents/types.js';
import { loadTask, type LoadedTask, type TaskLock } from '../../src/config/schema.js';
import { buildTaskImage } from '../../src/image.js';
import { runOnce, type RunOutcome, type RunRequest } from '../../src/run.js';
import { validateTask } from '../../src/validate.js';
import { buildFixture, ensureFixtureBase, type Fixture, type Variant } from './fixture.js';

export const PINNED = 'pinned-model';
export const API_KEY = 'sk-fake-0123456789abcdefQWERTY';
export const CAPS: Capabilities = { read: true, edit: true, shell: true, web: false, mcp: false, subagents: false };

export interface Stub {
  port: number;
  requests: string[];
  close(): Promise<void>;
}

/** A plain TCP server standing in for the model API. The proxy tunnels to it. */
export async function startStub(): Promise<Stub> {
  const requests: string[] = [];
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n') && !s.writableEnded) {
        requests.push(buf);
        const body = '{"ok":true}';
        s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      }
    });
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '0.0.0.0', r));
  const port = (server.address() as net.AddressInfo).port;
  return { port, requests, close: () => new Promise((r) => server.close(() => r())) };
}

export interface World {
  fx: Fixture;
  task: LoadedTask;
  lock: TaskLock;
  imageTag: string;
  stub: Stub;
  results: string;
}

export async function setupWorld(variant: Variant = 'default', maxPatchBytes?: number): Promise<World> {
  const base = await ensureFixtureBase();
  const fx = await buildFixture({ baseImage: base, variant, maxPatchBytes });
  const task = loadTask(fx.taskConfigPath);
  const img = await buildTaskImage(task.config, task.repoPath);
  const v = await validateTask(task);
  if (!v.eligible || !v.lock) throw new Error('fixture task is not eligible: ' + v.problems.join('; '));
  const stub = await startStub();
  return { fx, task, lock: v.lock, imageTag: img.tag, stub, results: path.join(mkdtempSync(path.join(tmpdir(), 'pilot-results-')), 'results') };
}

export interface ScenarioOptions {
  timeoutSec?: number;
  hostEnv?: NodeJS.ProcessEnv;
  mode?: 'real' | 'smoke';
  hooks?: RunRequest['hooks'];
  extraEnv?: Record<string, string>;
  attempt?: number;
  imageTag?: string;
  lock?: TaskLock;
}

let counter = 0;

export async function scenario(w: World, behavior: string, o: ScenarioOptions = {}): Promise<RunOutcome> {
  const adapter = new FakeAdapter({ behavior, fixFiles: w.fx.fixFiles, fixSha: w.fx.fixCommit, extraEnv: o.extraEnv });
  return runOnce({
    suiteRunId: `suite-${behavior}-${++counter}`,
    task: w.task,
    lock: o.lock ?? w.lock,
    imageTag: o.imageTag ?? w.imageTag,
    agent: { id: 'fake-a', adapter: 'fake', model: PINNED, trainingCutoff: '2025-01-01', args: [] },
    adapter,
    capabilities: CAPS,
    attempt: o.attempt ?? 1,
    mode: o.mode ?? 'real',
    resultsRoot: w.results,
    hostEnv: o.hostEnv ?? { FAKE_API_KEY: API_KEY },
    agentTimeoutSec: o.timeoutSec ?? 25,
    hooks: { hostMap: { 'model.test': `host.docker.internal:${w.stub.port}` }, ...(o.hooks ?? {}) },
  });
}
