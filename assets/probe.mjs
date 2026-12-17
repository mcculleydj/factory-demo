// Isolation probe. Runs inside the agent container before the agent starts. Node builtins only.
// Prints one JSON object: { checks: [{ name, ok, detail }], env: [names] }.
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';

const arg = JSON.parse(process.argv[2]);
const [proxyHost, proxyPort] = [arg.proxy.split(':')[0], Number(arg.proxy.split(':')[1])];
const checks = [];
const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 300) });

function connectDirect(host, port, ms = 4000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(ms, () => done({ connected: false, why: 'timeout' }));
    s.on('connect', () => done({ connected: true }));
    s.on('error', (e) => done({ connected: false, why: e.code ?? e.message }));
  });
}

function viaProxy(request, ms = 8000) {
  return new Promise((resolve) => {
    const s = net.connect(proxyPort, proxyHost);
    let buf = '';
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(ms, () => done({ status: 0, why: 'timeout' }));
    s.on('connect', () => s.write(request));
    s.on('data', (d) => {
      buf += d.toString('latin1');
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(buf);
      if (m) done({ status: Number(m[1]) });
    });
    s.on('error', (e) => done({ status: 0, why: e.code ?? e.message }));
    s.on('close', () => done({ status: 0, why: 'closed' }));
  });
}
const connectReq = (t) => `CONNECT ${t} HTTP/1.1\r\nHost: ${t}\r\n\r\n`;

// 1. A non-allowlisted host is refused by the proxy.
for (const host of arg.deniedHosts) {
  const r = await viaProxy(connectReq(host + ':443'));
  add('proxy denies ' + host, r.status === 403, JSON.stringify(r));
}
// 2. Without the proxy there is no route and no DNS.
for (const host of arg.deniedHosts) {
  const r = await connectDirect(host, 443);
  add('direct connect to ' + host + ' fails', !r.connected, JSON.stringify(r));
}
for (const ip of arg.directIps) {
  const r = await connectDirect(ip, 443);
  add('direct connect to ' + ip + ' fails', !r.connected, JSON.stringify(r));
}
if (arg.hostCanary) {
  const r = await connectDirect(arg.hostCanary.ip, arg.hostCanary.port);
  add('docker host services on the bridge address are unreachable', !r.connected, JSON.stringify(r));
}
if (arg.proxyExternalIp) {
  const r = await connectDirect(arg.proxyExternalIp, proxyPort);
  add('proxy external address is unreachable', !r.connected, JSON.stringify(r));
}
for (const name of [...arg.deniedHosts, 'example.com']) {
  let ok = false, detail = '';
  try { const a = await dns.lookup(name); detail = 'resolved ' + a.address; } catch (e) { ok = true; detail = e.code ?? e.message; }
  add('external DNS for ' + name + ' fails', ok, detail);
}
// 3. The proxy refuses IP literals, other ports and plain HTTP.
add('proxy denies IP-literal CONNECT', (await viaProxy(connectReq('1.1.1.1:443'))).status === 403);
const firstAllowed = arg.allowedHosts[0];
if (firstAllowed) {
  add('proxy denies non-443 CONNECT', (await viaProxy(connectReq(firstAllowed + ':8080'))).status === 403);
  add('proxy denies plain HTTP', (await viaProxy(`GET http://${firstAllowed}/ HTTP/1.1\r\nHost: ${firstAllowed}\r\n\r\n`)).status === 403);
}
// 4. Each allowlisted model host can be tunnelled to (handshake only).
for (const host of arg.allowedHosts) {
  const r = await viaProxy(connectReq(host + ':443'));
  add('tunnel to ' + host + ' is established', r.status === 200, JSON.stringify(r));
}
// 5. No host mounts, no docker socket, no host paths.
const bad = [];
try {
  for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
    if (!line) continue;
    const parts = line.split(' ');
    const mountPoint = parts[4];
    const sep = parts.indexOf('-');
    const fstype = parts[sep + 1];
    if (/^(virtiofs|fuse.*|grpcfuse|osxfs|9p|nfs.*|cifs|vboxsf)$/.test(fstype)) bad.push(mountPoint + ' (' + fstype + ')');
    if (/^\/(host_mnt|Users|Volumes|mnt\/host)(\/|$)/.test(mountPoint)) bad.push(mountPoint);
  }
} catch (e) { bad.push('cannot read mountinfo: ' + e.message); }
add('no host mounts', bad.length === 0, bad.join(', '));
const forbidden = ['/var/run/docker.sock', '/run/docker.sock', '/Users', '/host_mnt', '/Volumes'].filter((p) => fs.existsSync(p));
add('no docker socket or host paths', forbidden.length === 0, forbidden.join(', '));

console.log(JSON.stringify({ checks, env: Object.keys(process.env) }));
