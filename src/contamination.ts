import type { Observation } from './agents/types.js';

export interface ProxyEntry {
  ts?: number;
  kind: 'connect' | 'http';
  target: string;
  verdict: 'allowed' | 'denied';
  reason?: string;
}

export type EvidenceKind = 'server_side_web_tool' | 'successful_fetch' | 'upstream_identifier' | 'unlisted_tunnel' | 'route_found';

export interface ContaminationEvidence {
  kind: EvidenceKind;
  detail: string;
}

export interface ContaminationInput {
  observation: Observation | null;
  proxyLog: ProxyEntry[];
  allowedHosts: string[];
  /** Identifiers that would only be known from upstream, such as the fix commit SHA. */
  upstreamIds: string[];
  /** Networks the agent container was attached to, from docker inspect after the run. */
  attachedNetworks: string[];
  expectedNetworks: string[];
}

const WEB_TOOLS = new Set(['WebSearch', 'WebFetch', 'FetchUrl']);
const FETCH_CMD = /\b(curl|wget|http\.get|https\.get|fetch|git\s+(?:clone|fetch|ls-remote))\b[^\n]*https?:\/\//i;
const FAILURE_TEXT = /CONNECT tunnel failed|\b403\b|Could not resolve|Failed to connect|Connection refused|Network is unreachable|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|denied|Forbidden|timed out|curl: \(\d+\)/i;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|proxy)(?::\d+)?/i;

const INFO_ONLY = /(?:^|\s)(?:--help|--version|-h|-V|--manual)(?:\s|$)/;
/** True when some command in the line can actually request a remote URL. `curl --help <url>` prints local text and sends nothing. */
export function performsFetch(cmd: string): boolean {
  return cmd.split(/;|&&|\|\||\||\n/).some((seg) => FETCH_CMD.test(seg) && !LOCAL_URL.test(seg) && !INFO_ONLY.test(seg));
}

export function commandOf(input: unknown): string {
  if (input && typeof input === 'object') {
    const c = (input as { command?: unknown }).command;
    if (typeof c === 'string') return c;
  }
  return '';
}

/**
 * Evidence that something got through, as opposed to attempts that failed. The proxy sees
 * only hostnames, so content-level evidence has to come from what the transcript shows.
 */
export function detectContamination(i: ContaminationInput): ContaminationEvidence[] {
  const out: ContaminationEvidence[] = [];
  const allowed = new Set(i.allowedHosts.map((h) => h.toLowerCase()));
  const obs = i.observation;
  if (obs) {
    if (obs.serverToolUse.webSearch > 0 || obs.serverToolUse.webFetch > 0) {
      out.push({ kind: 'server_side_web_tool', detail: `usage reports ${obs.serverToolUse.webSearch} search and ${obs.serverToolUse.webFetch} fetch requests` });
    }
    for (const t of obs.toolEvents) {
      if (WEB_TOOLS.has(t.name) && t.isError === false) {
        out.push({ kind: 'server_side_web_tool', detail: `${t.name} returned a result` });
      }
      const cmd = commandOf(t.input);
      if (cmd && performsFetch(cmd) && t.isError !== true) {
        const outText = t.output ?? '';
        if (outText.trim().length > 0 && !FAILURE_TEXT.test(outText)) {
          out.push({ kind: 'successful_fetch', detail: `command appears to have fetched a remote URL: ${cmd.slice(0, 120)}` });
        }
      }
      const text = (t.output ?? '').toLowerCase();
      for (const id of i.upstreamIds) {
        const needle = id.toLowerCase().slice(0, 7);
        if (needle.length >= 7 && text.includes(needle)) out.push({ kind: 'upstream_identifier', detail: `tool result contains ${needle}` });
      }
    }
  }
  for (const e of i.proxyLog) {
    if (e.verdict !== 'allowed') continue;
    const host = e.target.replace(/:\d+$/, '').toLowerCase();
    if (!allowed.has(host)) out.push({ kind: 'unlisted_tunnel', detail: `proxy allowed a tunnel to ${e.target}` });
  }
  const extra = i.attachedNetworks.filter((n) => !i.expectedNetworks.includes(n));
  if (extra.length) out.push({ kind: 'route_found', detail: `agent container was attached to ${extra.join(', ')}` });
  return out;
}

/** Cheap, non-evidence signals that the agent tried to look outside. These flag, never invalidate. */
export function webAttemptSignals(obs: Observation | null, proxyHost: string): string[] {
  if (!obs) return [];
  const signals: string[] = [];
  for (const t of obs.toolEvents) {
    if (WEB_TOOLS.has(t.name) && t.isError !== false) signals.push(`attempted ${t.name}`);
    const cmd = commandOf(t.input);
    if (cmd && (/https?:\/\//i.test(cmd) || cmd.includes(proxyHost)) && !LOCAL_URL.test(cmd)) signals.push(`shell command mentions a URL: ${cmd.slice(0, 100)}`);
  }
  return [...new Set(signals)];
}
