import path from 'node:path';

export type TestStatus = 'pass' | 'fail' | 'skip';

export interface ParsedRun {
  tests: Map<string, TestStatus>;
  /** The file itself failed to load or run (a file-level failure rather than an assertion). */
  fileFailure: boolean;
  parseError?: string;
}

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };
const unescapeXml = (s: string) => s.replace(/&(?:lt|gt|amp|quot|apos);/g, (m) => ENTITIES[m] ?? m);

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp('\\b' + name + '="([^"]*)"').exec(attrs);
  return m ? unescapeXml(m[1]!) : undefined;
}

export const testId = (file: string, name: string): string => `${file}::${name}`;

/** Parses JUnit XML. Test IDs are prefixed with the file the command was run for. */
export function parseJunit(xml: string, file: string): ParsedRun {
  const tests = new Map<string, TestStatus>();
  if (!/<testsuites?\b/.test(xml)) return { tests, fileFailure: false, parseError: 'no <testsuites> element in result file' };
  let fileFailure = false;
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(re)) {
    const attrs = m[1] ?? '';
    const body = m[2] ?? '';
    const name = attr(attrs, 'name');
    if (name === undefined) continue;
    const classname = attr(attrs, 'classname');
    let status: TestStatus = 'pass';
    if (/<(?:failure|error)\b/.test(body) || attr(attrs, 'failure') !== undefined) status = 'fail';
    else if (/<skipped\b/.test(body)) status = 'skip';
    const named = classname && classname !== 'test' && classname !== file ? `${classname} > ${name}` : name;
    if (status === 'fail' && (name === file || name === path.basename(file))) fileFailure = true;
    tests.set(testId(file, named), status);
  }
  return { tests, fileFailure };
}

export function parseGenericJson(text: string, file: string): ParsedRun {
  const tests = new Map<string, TestStatus>();
  try {
    const v = JSON.parse(text) as unknown;
    const arr = Array.isArray(v) ? v : (v as { tests?: unknown }).tests;
    if (!Array.isArray(arr)) return { tests, fileFailure: false, parseError: 'expected an array of tests' };
    for (const t of arr as { id?: unknown; status?: unknown }[]) {
      if (typeof t.id !== 'string') continue;
      const s = t.status === 'pass' || t.status === 'fail' || t.status === 'skip' ? t.status : 'fail';
      tests.set(testId(file, t.id), s);
    }
    return { tests, fileFailure: false };
  } catch (e) {
    return { tests, fileFailure: false, parseError: 'invalid JSON result: ' + (e instanceof Error ? e.message : String(e)) };
  }
}

export const EXIT_CODE_TEST = '__exit_code__';

export function parseExitCode(code: number | null, file: string): ParsedRun {
  return { tests: new Map([[testId(file, EXIT_CODE_TEST), code === 0 ? 'pass' : 'fail']]), fileFailure: false };
}

export function passing(run: Map<string, TestStatus>): Set<string> {
  return new Set([...run].filter(([, s]) => s === 'pass').map(([id]) => id));
}
