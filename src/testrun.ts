import { randomBytes } from 'node:crypto';
import type { TaskConfig } from './config/schema.js';
import type { Container } from './container.js';
import { parseExitCode, parseGenericJson, parseJunit, type ParsedRun, type TestStatus } from './tests-eval.js';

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

/** One pass over the original template, so text inside a file name is never read as a placeholder. */
export function expandCommand(template: string, file: string, result: string): string {
  return template.replace(/\{(?:file|result)\}/g, (token) => (token === '{file}' ? shellQuote(file) : result));
}

/**
 * Runs the team's test command inside a container, once per file, and parses the result file.
 * Malformed or missing result files become file failures with no statuses, never passing tests.
 * A docker failure (as opposed to a failing command) throws.
 */
export async function runTestFiles(c: Container, tests: TaskConfig['tests'], files: string[], user: string): Promise<TestRun> {
  const out: TestRun = { tests: new Map(), files: [] };
  const token = randomBytes(6).toString('hex');
  let n = 0;
  for (const file of [...files].sort()) {
    // A fresh path per execution, removed first, so a report from an earlier run can never be read again.
    const result = `/tmp/pilot-result-${token}-${n++}`;
    await c.execLaunched(`rm -f ${result}`, { user, timeoutMs: 30_000 });
    const r = await c.execLaunched(expandCommand(tests.command, file, result), { user, timeoutMs: tests.timeoutSec * 1000 });
    const log = (r.stdout + (r.stderr ? '\n[stderr]\n' + r.stderr : '')).slice(0, RESULT_LIMIT);
    const fr: FileRun = { file, exitCode: r.code, timedOut: r.timedOut, fileFailure: false, log };
    let parsed: ParsedRun;
    if (tests.format === 'exit-code') parsed = parseExitCode(r.timedOut ? null : r.code, file);
    else {
      const rf = await c.execLaunched(`head -c ${RESULT_LIMIT + 1} ${result}`, { user, timeoutMs: 30_000 });
      if (rf.code !== 0 || rf.timedOut || rf.stdout.length === 0) parsed = { tests: new Map<string, TestStatus>(), fileFailure: true, parseError: 'no result file was produced' };
      else if (rf.truncated || Buffer.byteLength(rf.stdout) > RESULT_LIMIT) parsed = { tests: new Map<string, TestStatus>(), fileFailure: true, parseError: `result file is larger than ${RESULT_LIMIT} bytes` };
      else {
        fr.log += '\n[result file]\n' + rf.stdout.slice(0, 200_000);
        parsed = tests.format === 'junit' ? parseJunit(rf.stdout, file) : parseGenericJson(rf.stdout, file);
        if (parsed.parseError) parsed = { tests: new Map<string, TestStatus>(), fileFailure: true, parseError: parsed.parseError };
      }
    }
    if (r.timedOut) parsed = { tests: new Map<string, TestStatus>(), fileFailure: true, parseError: 'test command timed out' };
    fr.fileFailure = parsed.fileFailure;
    fr.parseError = parsed.parseError;
    for (const [id, st] of parsed.tests) out.tests.set(id, st);
    out.files.push(fr);
  }
  return out;
}

export const fileOfId = (id: string): string => decodeURIComponent(id.slice(0, id.indexOf('::')));
