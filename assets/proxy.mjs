// Filtering CONNECT proxy. Runs inside the proxy container. Node builtins only.
// Allows only CONNECT <allowlisted host>:443. Everything else is refused and logged.
import http from 'node:http';
import net from 'node:net';

const cfg = JSON.parse(process.env.PROXY_CONFIG ?? '{}');
const allowed = new Set((cfg.allowedHosts ?? []).map((h) => h.toLowerCase()));
const hostMap = cfg.hostMap ?? {};
const log = (e) => console.log(JSON.stringify({ ts: Date.now(), ...e }));

const server = http.createServer((req, res) => {
  log({ kind: 'http', target: String(req.headers.host ?? req.url), verdict: 'denied', reason: 'plain HTTP is not allowed' });
  res.writeHead(403, { 'content-type': 'text/plain' });
  res.end('denied');
});

function parseTarget(t) {
  const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(t ?? '');
  return m ? { host: m[1].toLowerCase(), port: Number(m[2]) } : null;
}

server.on('connect', (req, client, head) => {
  const target = req.url ?? '';
  const deny = (reason) => {
    log({ kind: 'connect', target, verdict: 'denied', reason });
    client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  };
  const t = parseTarget(target);
  if (!t) return deny('malformed target');
  if (t.port !== 443) return deny('only port 443 is allowed');
  if (net.isIP(t.host) || t.host.startsWith('[')) return deny('IP literals are not allowed');
  if (!allowed.has(t.host)) return deny('host is not on the allowlist');
  const mapped = hostMap[t.host];
  let upstreamHost = t.host;
  let upstreamPort = 443;
  if (mapped) {
    const i = mapped.lastIndexOf(':');
    upstreamHost = mapped.slice(0, i);
    upstreamPort = Number(mapped.slice(i + 1));
  }
  const up = net.connect(upstreamPort, upstreamHost, () => {
    log({ kind: 'connect', target, verdict: 'allowed' });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
  });
  up.on('error', (e) => {
    log({ kind: 'connect', target, verdict: 'denied', reason: 'upstream error: ' + e.code });
    client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  client.on('error', () => up.destroy());
  client.on('close', () => up.destroy());
  up.on('close', () => client.destroy());
});

server.listen(cfg.port ?? 3128, '0.0.0.0', () => log({ kind: 'ready' }));
