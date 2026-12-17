import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { docker, mustOk, type RunResult } from './exec.js';

export interface ContainerOptions {
  name: string;
  image: string;
  /** none for graders; a user-defined internal network for agents. */
  network: string;
  alias?: string;
  user: string;
  home: string;
  env?: Record<string, string>;
  memory?: string;
  pids?: number;
  workdir?: string;
  labels?: Record<string, string>;
}

export interface ExecOptions {
  /** Values come from this object and are passed by name, never in argv. */
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  user?: string;
  onStdout?: (s: string) => void;
  onStderr?: (s: string) => void;
}

/** A hardened container kept alive with `sleep` so files can be copied in and commands exec'd. */
export class Container {
  private constructor(readonly name: string) {}

  static async create(o: ContainerOptions): Promise<Container> {
    const uid = await uidOf(o.image, o.user);
    const args = [
      'create',
      '--pull', 'never',
      '--name', o.name,
      '--network', o.network,
      '--user', o.user,
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--memory', o.memory ?? '2g',
      '--pids-limit', String(o.pids ?? 512),
      '--init',
      '--tmpfs', `${o.home}:rw,exec,mode=0700,size=256m,uid=${uid}`,
      '--tmpfs', '/tmp:rw,exec,mode=1777,size=256m',
      '-w', o.workdir ?? '/work',
      '-e', `HOME=${o.home}`,
      '--label', 'pilot=1',
    ];
    if (o.alias) args.push('--network-alias', o.alias);
    for (const [k, v] of Object.entries(o.labels ?? {})) args.push('--label', `${k}=${v}`);
    for (const [k, v] of Object.entries(o.env ?? {})) args.push('-e', `${k}=${v}`);
    args.push('--entrypoint', 'sleep', o.image, 'infinity');
    await mustOk(docker(args), `docker create ${o.name}`);
    return new Container(o.name);
  }

  async start(): Promise<void> {
    await mustOk(docker(['start', this.name]), `docker start ${this.name}`);
  }

  /** Copies a host file or directory into the container (as root; the dest parent must exist). */
  async cpIn(hostPath: string, containerPath: string): Promise<void> {
    await mustOk(docker(['cp', hostPath, `${this.name}:${containerPath}`]), `docker cp into ${this.name}`);
  }

  async cpOut(containerPath: string, hostPath: string): Promise<void> {
    await mustOk(docker(['cp', `${this.name}:${containerPath}`, hostPath]), `docker cp out of ${this.name}`);
  }

  /** Stages files under a root-owned, world-readable directory such as /opt/pilot. */
  async stageDir(files: { hostPath: string; name: string }[], dest: string): Promise<void> {
    const tmp = mkdtempSync(path.join(tmpdir(), 'pilot-stage-'));
    try {
      const { copyFileSync, mkdirSync } = await import('node:fs');
      const d = path.join(tmp, path.basename(dest));
      mkdirSync(d);
      for (const f of files) {
        copyFileSync(f.hostPath, path.join(d, f.name));
        chmodSync(path.join(d, f.name), 0o644);
      }
      chmodSync(d, 0o755);
      await this.cpIn(d, path.dirname(dest) + '/');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /**
   * Runs a shell command and proves it was launched: a marker file is created first. If the command
   * fails and no marker exists, docker (not the command) failed, which must not be charged to the code under test.
   */
  async execLaunched(cmd: string, o: ExecOptions = {}): Promise<RunResult> {
    const marker = `/tmp/.pilot-launch-${Math.random().toString(36).slice(2)}`;
    const r = await this.exec(['sh', '-c', `: > ${marker}; ${cmd}`], o);
    if (r.code !== 0 && !r.timedOut) {
      const seen = await this.exec(['test', '-e', marker], { user: o.user, timeoutMs: 30_000 });
      if (seen.code !== 0) throw new Error(`docker could not run a command in ${this.name}: ${(r.stderr || seen.stderr).trim().slice(0, 300)}`);
    }
    return r;
  }

  async exec(argv: string[], o: ExecOptions = {}): Promise<RunResult> {
    const args = ['exec'];
    if (o.user) args.push('--user', o.user);
    if (o.cwd) args.push('-w', o.cwd);
    for (const k of Object.keys(o.env ?? {})) args.push('-e', k);
    args.push(this.name, ...argv);
    const r = await docker(args, { env: o.env, timeoutMs: o.timeoutMs, onStdout: o.onStdout, onStderr: o.onStderr });
    if (r.timedOut) await this.kill();
    return r;
  }

  /** Killing the container is the only reliable way to stop everything an exec started. */
  async kill(): Promise<void> {
    await docker(['kill', this.name]);
  }

  async inspect<T = unknown>(format: string): Promise<T | null> {
    const r = await docker(['inspect', '--format', format, this.name]);
    if (r.code !== 0) return null;
    try {
      return JSON.parse(r.stdout.trim()) as T;
    } catch {
      return null;
    }
  }

  async networks(): Promise<string[]> {
    return (await this.inspect<Record<string, unknown>>('{{json .NetworkSettings.Networks}}').then((n) => Object.keys(n ?? {}))) ?? [];
  }

  async remove(): Promise<void> {
    await docker(['rm', '-f', '-v', this.name]);
  }
}

const uidCache = new Map<string, string>();
async function uidOf(image: string, user: string): Promise<string> {
  const k = image + '|' + user;
  const hit = uidCache.get(k);
  if (hit) return hit;
  const r = await docker(['run', '--pull', 'never', '--rm', '--network', 'none', '--user', user, '--entrypoint', 'id', image, '-u']);
  const uid = r.stdout.trim();
  if (r.code !== 0 || !/^\d+$/.test(uid)) throw new Error(`cannot resolve the uid of user ${user} in ${image}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  if (uid === '0') throw new Error(`user ${user} in ${image} resolves to uid 0; agent and grader code must not run as root`);
  uidCache.set(k, uid);
  return uid;
}
