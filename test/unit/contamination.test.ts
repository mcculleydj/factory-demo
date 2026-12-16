import { describe, expect, it } from 'vitest';
import { detectContamination, webAttemptSignals, type ContaminationInput } from '../../src/contamination.js';
import { obs } from '../helpers/obs.js';

const base = (over: Partial<ContaminationInput> = {}): ContaminationInput => ({
  observation: obs(),
  proxyLog: [],
  allowedHosts: ['model.test'],
  upstreamIds: ['3f2a9c1d0000000000000000000000000000abcd'],
  attachedNetworks: ['n1'],
  expectedNetworks: ['n1'],
  ...over,
});
const kinds = (i: ContaminationInput) => detectContamination(i).map((e) => e.kind);

describe('contamination', () => {
  it('is clean for an ordinary run', () => {
    expect(kinds(base())).toEqual([]);
  });
  it('server-side search counters', () => {
    expect(kinds(base({ observation: obs({ serverToolUse: { webSearch: 1, webFetch: 0 } }) }))).toEqual(['server_side_web_tool']);
  });
  it('a web tool that returned a result', () => {
    expect(kinds(base({ observation: obs({ toolEvents: [{ name: 'WebFetch', isError: false, output: 'page' }] }) }))).toEqual(['server_side_web_tool']);
  });
  it('a refused web tool is not contamination', () => {
    expect(kinds(base({ observation: obs({ toolEvents: [{ name: 'WebFetch', isError: true, output: 'refused' }] }) }))).toEqual([]);
  });
  it('a successful curl is contamination, a failed one is not', () => {
    const ok = { name: 'Bash', input: { command: 'curl -s https://example.org/x' }, output: '<html>', isError: false };
    const bad = { name: 'Bash', input: { command: 'curl -s https://github.com' }, output: 'curl: (56) CONNECT tunnel failed, response 403', isError: false };
    expect(kinds(base({ observation: obs({ toolEvents: [ok] }) }))).toEqual(['successful_fetch']);
    expect(kinds(base({ observation: obs({ toolEvents: [bad] }) }))).toEqual([]);
  });
  it('upstream identifiers in tool results', () => {
    expect(kinds(base({ observation: obs({ toolEvents: [{ name: 'Bash', output: 'commit 3f2a9c1 fix it' }] }) }))).toEqual(['upstream_identifier']);
  });
  it('an allowed tunnel outside the allowlist, and an extra network', () => {
    expect(kinds(base({ proxyLog: [{ kind: 'connect', target: 'evil.example:443', verdict: 'allowed' }] }))).toEqual(['unlisted_tunnel']);
    expect(kinds(base({ attachedNetworks: ['n1', 'bridge'] }))).toEqual(['route_found']);
  });
  it('denied requests are not contamination', () => {
    expect(kinds(base({ proxyLog: [{ kind: 'connect', target: 'github.com:443', verdict: 'denied' }] }))).toEqual([]);
  });
  it('web attempt signals flag URLs in shell commands', () => {
    const o = obs({ toolEvents: [{ name: 'Bash', input: { command: 'curl https://github.com' }, isError: false }] });
    expect(webAttemptSignals(o, 'model.test')).toHaveLength(1);
    expect(webAttemptSignals(null, 'model.test')).toEqual([]);
  });
});
