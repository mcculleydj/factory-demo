import { chmodSync, mkdtempSync, rmSync, copyFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Container } from './container.js';
import type { ContaminationEvidence, ProxyEntry } from './contamination.js';
import { checkEnvPolicy, type RunMode } from './env-policy.js';
import { HarnessError } from './errors.js';
import { docker, mustOk } from './exec.js';

export const ASSETS_DIR = fileURLToPath(new URL('../assets/', import.meta.url));
export const PROXY_ADDR = 'proxy:3128';
export const DEFAULT_PROXY_IMAGE = 'node:22-bookworm-slim';

export interface InfraOptions {
  runId: string;
  allowedHosts: string[];
  /** Test hook: maps an allowlisted host name to host:port instead of the real host:443. */
  hostMap?: Record<string, string>;
  proxyImage?: string;
}

export interface Infra {
  network: string;
  proxyName: string;
  proxyExternalIp: string | null;
  /** First address of the network's subnet, where Docker puts the host side of a bridge. */
  gatewayIp: string | null;
  allowedHosts: string[];
  proxyLog(): Promise<{ entries: ProxyEntry[]; raw: string }>;
  stop(): Promise<void>;
}

/** An internal network with no gateway, plus the filtering proxy that bridges it to the outside. */
export async function startInfra(o: InfraOptions): Promise<Infra> {
  const network = `pilot-net-${o.runId}`;
  const proxyName = `pilot-proxy-${o.runId}`;
  const stop = async () => {
    await docker(['rm', '-f', '-v', proxyName]);
    let last = '';
    for (let i = 0; i < 5; i++) {
      const r = await docker(['network', 'rm', network]);
      if (r.code === 0 || /No such network|not found/i.test(r.stderr)) return;
      last = r.stderr.trim();
      await new Promise((res) => setTimeout(res, 500));
    }
    console.error(`WARNING: could not remove network ${network}: ${last}`);
  };
  try {
    await mustOk(docker(['network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', 'pilot=1', network]), 'create internal network');
    const cfg = JSON.stringify({ allowedHosts: o.allowedHosts, hostMap: o.hostMap ?? {}, port: 3128 });
    await mustOk(
      docker([
        'create', '--pull', 'never', '--name', proxyName, '--network', network, '--network-alias', 'proxy',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '256m', '--pids-limit', '128',
        '--user', 'node', '--label', 'pilot=1', '-e', `PROXY_CONFIG=${cfg}`,
        '--entrypoint', 'node', o.proxyImage ?? process.env.PILOT_PROXY_IMAGE ?? DEFAULT_PROXY_IMAGE, '/opt/pilot/proxy.mjs',
      ]),
      'create proxy container',
    );
    const tmp = mkdtempSync(path.join(tmpdir(), 'pilot-proxy-'));
    try {
      mkdirSync(path.join(tmp, 'pilot'));
      copyFileSync(path.join(ASSETS_DIR, 'proxy.mjs'), path.join(tmp, 'pilot', 'proxy.mjs'));
      // Explicit modes: a restrictive host umask would otherwise make these unreadable to the proxy user.
      chmodSync(path.join(tmp, 'pilot'), 0o755);
      chmodSync(path.join(tmp, 'pilot', 'proxy.mjs'), 0o644);
      await mustOk(docker(['cp', path.join(tmp, 'pilot'), `${proxyName}:/opt/`]), 'copy proxy script');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    await mustOk(docker(['network', 'connect', 'bridge', proxyName]), 'connect proxy to the outside network');
    await mustOk(docker(['start', proxyName]), 'start proxy');
    const deadline = Date.now() + 20_000;
    let ready = false;
    while (Date.now() < deadline && !ready) {
      const l = await docker(['logs', proxyName]);
      ready = /"kind":"ready"/.test(l.stdout);
      if (!ready) await new Promise((r) => setTimeout(r, 200));
    }
    if (!ready) throw new Error('proxy did not become ready: ' + (await docker(['logs', proxyName])).stderr.slice(-400));
    const sub = await docker(['network', 'inspect', '--format', '{{(index .IPAM.Config 0).Subnet}}', network]);
    const m = /^(\d+\.\d+\.\d+)\.\d+\/\d+$/.exec(sub.stdout.trim());
    const gatewayIp = m ? `${m[1]}.1` : null;
    const ipr = await docker(['inspect', '--format', '{{(index .NetworkSettings.Networks "bridge").IPAddress}}', proxyName]);
    const proxyExternalIp = ipr.code === 0 && ipr.stdout.trim() ? ipr.stdout.trim() : null;
    return {
      network,
      proxyName,
      proxyExternalIp,
      gatewayIp,
      allowedHosts: o.allowedHosts,
      stop,
      async proxyLog() {
        const l = await docker(['logs', proxyName]);
        const entries: ProxyEntry[] = [];
        for (const line of l.stdout.split('\n')) {
          try {
            const e = JSON.parse(line) as ProxyEntry & { kind: string };
            if (e.kind === 'connect' || e.kind === 'http') entries.push(e);
          } catch {
            /* not a log line */
          }
        }
        return { entries, raw: l.stdout };
      },
    };
  } catch (e) {
    await stop();
    throw new HarnessError('proxy_start', e instanceof Error ? e.message : String(e));
  }
}

/**
 * A listener on the Docker host's own network. If the agent container can connect to it through the
 * bridge address, the internal network does not isolate the host, and the preflight must fail.
 */
export async function startHostCanary(): Promise<{ port: number; stop(): Promise<void> }> {
  const name = `pilot-canary-${Math.random().toString(36).slice(2, 8)}`;
  const port = 40000 + Math.floor(Math.random() * 20000);
  const r = await docker([
    'run', '-d', '--rm', '--pull', 'never', '--name', name, '--network', 'host', '--label', 'pilot=1', '--cap-drop', 'ALL', '--user', 'node',
    '--entrypoint', 'node', process.env.PILOT_PROXY_IMAGE ?? DEFAULT_PROXY_IMAGE,
    '-e', `require('net').createServer((s) => s.end('canary')).listen(${port}, '0.0.0.0')`,
  ]);
  if (r.code !== 0) throw new HarnessError('isolation_preflight', `could not start the host-reachability canary: ${r.stderr.trim().slice(0, 200)}`);
  await new Promise((res) => setTimeout(res, 800));
  return { port, stop: async () => void (await docker(['rm', '-f', name])) };
}

export interface PreflightCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PreflightInput {
  container: Container;
  infra: Infra;
  mode: RunMode;
  specEnv: Record<string, string>;
  secretEnv: string[];
  imageEnvNames: string[];
  hostEnv: NodeJS.ProcessEnv;
  deniedHosts?: string[];
}

const ALWAYS_PRESENT = ['HOME', 'HOSTNAME', 'PATH', 'PWD', 'SHLVL', '_', 'TERM', 'HTTPS_PROXY', 'https_proxy'];

/** Proves the isolation from inside the very container the agent will run in. Any failure is fatal. */
export async function preflight(i: PreflightInput): Promise<{ ok: boolean; checks: PreflightCheck[] }> {
  const checks: PreflightCheck[] = [];
  const problems = checkEnvPolicy({ mode: i.mode, specEnv: i.specEnv, secretEnv: i.secretEnv, hostEnv: i.hostEnv, imageEnv: i.imageEnvNames });
  checks.push({ name: 'environment policy', ok: problems.length === 0, detail: problems.join('; ') });
  if (!i.infra.proxyExternalIp) checks.push({ name: 'proxy external address is known', ok: false, detail: 'docker did not report the proxy address on the outside network' });
  if (!i.infra.gatewayIp) checks.push({ name: 'network gateway address is known', ok: false, detail: 'could not determine the bridge address' });
  const canary = i.infra.gatewayIp ? await startHostCanary() : null;
  const arg = {
    hostCanary: canary && i.infra.gatewayIp ? { ip: i.infra.gatewayIp, port: canary.port } : null,
    proxy: PROXY_ADDR,
    allowedHosts: i.infra.allowedHosts,
    deniedHosts: i.deniedHosts ?? ['github.com'],
    directIps: ['140.82.112.3', '1.1.1.1'],
    proxyExternalIp: i.infra.proxyExternalIp,
  };
  await i.container.stageDir([{ hostPath: path.join(ASSETS_DIR, 'probe.mjs'), name: 'probe.mjs' }], '/opt/pilot-probe');
  const r = await i.container.exec(['node', '/opt/pilot-probe/probe.mjs', JSON.stringify(arg)], { timeoutMs: 180_000 });
  await canary?.stop();
  let probe: { checks: PreflightCheck[]; env: string[] } | null = null;
  try {
    probe = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as { checks: PreflightCheck[]; env: string[] };
  } catch {
    checks.push({ name: 'probe ran', ok: false, detail: (r.stderr || r.stdout).slice(0, 300) });
  }
  if (probe) {
    checks.push(...probe.checks);
    const allowed = new Set([...ALWAYS_PRESENT, ...i.imageEnvNames, ...Object.keys(i.specEnv)]);
    const extra = probe.env.filter((n) => !allowed.has(n));
    checks.push({ name: 'container environment holds only allowlisted names', ok: extra.length === 0, detail: extra.join(', ') });
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export type { ContaminationEvidence };
