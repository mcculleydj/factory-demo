import type { TaskConfig } from './config/schema.js';
import type { Container } from './container.js';
import { parseExitCode, parseGenericJson, parseJunit, type TestStatus } from './tests-eval.js';

export interface FileRun {
  file: string;
  exitCode: number | null;
  timedOut: boolean;
  fileFailure: boolean;
  parseError?: string;
  log: string;
}

export interface TestRun {
  tests: Map<string, TestStatus>;
  files: FileRun[];
}

export const shellQuote = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";

const RESULT_LIMIT = 10 * 1024 * 1024;

/**
 * Runs the team's test command inside a container, once per file, and parses the result file.
 * Malformed or missing result files become file failures, never passing tests.
 */
export async function runTestFiles(c: Container, tests: TaskConfig['tests'], files: string[], user: string): Promise<TestRun> {
  const out: TestRun = { tests: new Map(), files: [] };
  let n = 0;
  for (const file of [...files].sort()) {
    const result = `/tmp/pilot-result-${n++}`;
    const cmd = tests.command.replaceAll('{file}', shellQuote(file)).replaceAll('{files}', files.map(shellQuote).join(' ')).replaceAll('{result}', result);
    const r = await c.exec(['sh', '-c', cmd], { user, timeoutMs: tests.timeoutSec * 1000 });
    const log = (r.stdout + (r.stderr ? '\n[stderr]\n' + r.stderr : '')).slice(0, RESULT_LIMIT);
    const fr: FileRun = { file, exitCode: r.code, timedOut: r.timedOut, fileFailure: false, log };
    let parsed;
    if (tests.format === 'exit-code') parsed = parseExitCode(r.timedOut ? null : r.code, file);
    else {
      const rf = await c.exec(['sh', '-c', `head -c ${RESULT_LIMIT} ${result}`], { user, timeoutMs: 30_000 });
      if (rf.code !== 0 || rf.timedOut || rf.stdout.length === 0) parsed = { tests: new Map<string, TestStatus>(), fileFailure: true, parseError: 'no result file was produced' };
      else {
        fr.log += '\n[result file]\n' + rf.stdout.slice(0, 200_000);
        parsed = tests.format === 'junit' ? parseJunit(rf.stdout, file) : parseGenericJson(rf.stdout, file);
        if (parsed.parseError) parsed = { ...parsed, fileFailure: true };
      }
    }
    if (r.timedOut) parsed = { ...parsed, fileFailure: true, parseError: parsed.parseError ?? 'test command timed out' };
    fr.fileFailure = parsed.fileFailure;
    fr.parseError = parsed.parseError;
    for (const [id, st] of parsed.tests) out.tests.set(id, st);
    out.files.push(fr);
  }
  return out;
}

export const fileOfId = (id: string): string => id.slice(0, id.indexOf('::'));
