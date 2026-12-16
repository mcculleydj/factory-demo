import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Uint8Array;
  timeoutMs?: number;
  maxBuffer?: number;
  /** Called with each chunk as it arrives, before buffering. Used to stream through the redactor. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  /** Output beyond maxBuffer was dropped from stdout/stderr. Callers that parse them must not trust them. */
  truncated: boolean;
}

/** Runs a program with an argv array (never a shell string). Resolves for any exit code. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const started = Date.now();
  const max = opts.maxBuffer ?? 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, signal: null, stdout: '', stderr: String(e), timedOut: false, durationMs: 0, truncated: false });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let sinkError: Error | undefined;
    const sink = (f: ((s: string) => void) | undefined, text: string) => {
      if (!f || sinkError) return;
      try {
        f(text);
      } catch (e) {
        // A failing evidence sink (disk full, bad path) must stop the run and surface, not vanish in an event listener.
        sinkError = e instanceof Error ? e : new Error(String(e));
        kill();
      }
    };
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs);
    }
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= max) out.push(d);
      else truncated = true;
      sink(opts.onStdout, outDecoder.write(d));
    });
    child.stderr.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= max) err.push(d);
      else truncated = true;
      sink(opts.onStderr, errDecoder.write(d));
    });
    child.stdin.on('error', () => undefined);
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, signal: null, stdout: '', stderr: String(e), timedOut, durationMs: Date.now() - started, truncated: false });
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (sinkError) return reject(sinkError);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        durationMs: Date.now() - started,
        truncated,
      });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

let cachedDocker: string | undefined;

/** The docker CLI is not always on PATH (Docker Desktop on macOS), so look in the usual places. */
export function dockerBin(): string {
  if (cachedDocker) return cachedDocker;
  const candidates: string[] = [];
  if (process.env.PILOT_DOCKER) candidates.push(process.env.PILOT_DOCKER);
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, 'docker'));
  candidates.push('/Applications/Docker.app/Contents/Resources/bin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker');
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error('docker CLI not found (set PILOT_DOCKER to its path)');
  cachedDocker = found;
  return found;
}

function dockerEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = dockerBin();
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Credential helpers live next to the CLI in Docker Desktop.
  env.PATH = path.dirname(bin) + path.delimiter + (env.PATH ?? '');
  return env;
}

export function docker(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return run(dockerBin(), args, { ...opts, env: dockerEnv(opts.env) });
}

export function git(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return run('git', args, {
    ...opts,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', ...opts.env },
  });
}

/** Raw stdout bytes of a git command; the string-based helpers decode as UTF-8 and would corrupt binary blobs. */
export function gitBytes(args: string[], cwd: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args.slice(0, 2).join(' ')} failed: ${stderr.toString('utf8').trim().slice(0, 400) || err.message}`));
      else resolve(stdout);
    });
  });
}

export async function mustOk(r: RunResult | Promise<RunResult>, what: string): Promise<RunResult> {
  const res = await r;
  if (res.code !== 0) throw new Error(`${what} failed (exit ${res.code}${res.timedOut ? ', timed out' : ''}): ${(res.stderr || res.stdout).trim().slice(0, 800)}`);
  return res;
}
