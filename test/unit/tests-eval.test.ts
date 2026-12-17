import { describe, expect, it } from 'vitest';
import { parseExitCode, parseGenericJson, parseJunit, passing } from '../../src/tests-eval.js';

const xml = `<?xml version="1.0"?>
<testsuites><testsuite name="x">
<testcase name="adds &amp; works" time="0.1" classname="test"/>
<testcase name="fails" time="0.1" classname="test"><failure type="x" message="bad"/></testcase>
<testcase name="attr failure" time="0.1" classname="test" failure="boom"/>
<testcase name="skipped" classname="test"><skipped/></testcase>
</testsuite></testsuites>`;

describe('tests-eval', () => {
  it('parses junit statuses and prefixes ids with the file', () => {
    const r = parseJunit(xml, 'test/a.js');
    expect(r.parseError).toBeUndefined();
    expect(r.tests.get('test/a.js::adds & works')).toBe('pass');
    expect(r.tests.get('test/a.js::fails')).toBe('fail');
    expect(r.tests.get('test/a.js::attr failure')).toBe('fail');
    expect(r.tests.get('test/a.js::skipped')).toBe('skip');
    expect([...passing(r.tests)]).toEqual(['test/a.js::adds & works']);
  });
  it('flags a file-level failure', () => {
    const x = '<testsuites><testsuite><testcase name="test/a.js" classname="test"><failure message="x"/></testcase></testsuite></testsuites>';
    expect(parseJunit(x, 'test/a.js').fileFailure).toBe(true);
  });
  it('treats garbage as a parse error, never as passing tests', () => {
    const r = parseJunit('<<<not xml', 'f');
    expect(r.parseError).toBeDefined();
    expect(r.tests.size).toBe(0);
    expect(parseGenericJson('{nope', 'f').parseError).toBeDefined();
    expect(parseGenericJson('{"tests":5}', 'f').parseError).toBeDefined();
  });
  it('parses generic json and defaults unknown statuses to fail', () => {
    const r = parseGenericJson(JSON.stringify([{ id: 'a', status: 'pass' }, { id: 'b', status: 'weird' }]), 'f');
    expect(r.tests.get('f::a')).toBe('pass');
    expect(r.tests.get('f::b')).toBe('fail');
  });
  it('maps an exit code to a single coarse test', () => {
    expect([...parseExitCode(0, 'f').tests.values()]).toEqual(['pass']);
    expect([...parseExitCode(1, 'f').tests.values()]).toEqual(['fail']);
  });
});
