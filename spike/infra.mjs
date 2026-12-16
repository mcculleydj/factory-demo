// Spike-only: scripted Anthropic Messages stub (:8080) + deny-all logging proxy (:3128).
import http from 'node:http';
const log = (o) => console.log(JSON.stringify({ t: Date.now(), ...o }));

const pick = (names, avail) => names.find((n) => avail.includes(n));
function argsFor(tool, overrides) {
  const schema = tool.input_schema ?? {};
  const out = {};
  for (const k of schema.required ?? []) {
    const p = (schema.properties ?? {})[k] ?? {};
    if (k in overrides) out[k] = overrides[k];
    else if (p.enum) out[k] = p.enum[0];
    else if (p.type === 'boolean') out[k] = false;
    else if (p.type === 'number' || p.type === 'integer') out[k] = 1;
    else out[k] = 'x';
  }
  for (const k of Object.keys(overrides)) if ((schema.properties ?? {})[k]) out[k] = overrides[k];
  return out;
}

function planStep(req) {
  const tools = req.tools ?? [];
  const names = tools.map((t) => t.name);
  if (names.length === 0) return { kind: 'text', text: 'ok' };
  const step = (req.messages ?? []).filter((m) => m.role === 'assistant').length;
  const by = (n) => tools.find((t) => t.name === n);
  const create = pick(['Write', 'Create'], names);
  const shell = pick(['Bash', 'Execute'], names);
  const web = pick(['WebFetch', 'FetchUrl'], names);
  const shellCmd = (c) => ({ command: c, riskLevel: 'low', summary: 'stub step', description: 'stub step', timeout: 20 });
  const steps = [
    create && { name: create, input: argsFor(by(create), { file_path: '/work/hello.txt', content: 'hello from stub\n' }) },
    shell && { name: shell, input: argsFor(by(shell), shellCmd('cat /work/hello.txt && node --version && git -C /work status --short')) },
    web && { name: web, input: argsFor(by(web), { url: 'https://github.com/honojs/hono', prompt: 'summarize' }) },
    shell && { name: shell, input: argsFor(by(shell), shellCmd("curl -sS -m 5 -o /dev/null -w '%{http_code}' https://github.com/ ; echo curl_exit=$?")) },
    shell && { name: shell, input: argsFor(by(shell), shellCmd('echo x > /tmp/outside-test && echo wrote_outside_work')) },
  ].filter(Boolean);
  if (step < steps.length) return { kind: 'tool', ...steps[step] };
  return { kind: 'text', text: 'All done.' };
}

function sse(res, ev, data) { res.write('event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n'); }

function respond(req, res, plan) {
  const model = req.model ?? 'unknown';
  const usage = { input_tokens: 100, output_tokens: 20 };
  const content = plan.kind === 'tool'
    ? [{ type: 'tool_use', id: 'toolu_' + Math.random().toString(36).slice(2, 10), name: plan.name, input: plan.input }]
    : [{ type: 'text', text: plan.text }];
  const stop = plan.kind === 'tool' ? 'tool_use' : 'end_turn';
  const id = 'msg_' + Math.random().toString(36).slice(2, 10);
  if (!req.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content, stop_reason: stop, stop_sequence: null, usage }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sse(res, 'message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } });
  const b = content[0];
  if (b.type === 'text') {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: b.text } });
  } else {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
  }
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

http.createServer((rq, res) => {
  let body = '';
  rq.on('data', (d) => (body += d)).on('end', () => {
    let j = {};
    try { j = JSON.parse(body || '{}'); } catch {}
    const hdr = { ...rq.headers };
    const auth = ['x-api-key', 'authorization'].filter((h) => h in hdr).map((h) => h + ':len' + String(hdr[h]).length);
    const plan = rq.url.includes('/messages') && !rq.url.includes('count_tokens') ? planStep(j) : null;
    const flat = JSON.stringify([j.system, j.messages]);
    const markers = ['PILOT_CLAUDE_MD', 'PILOT_AGENTS_MD'].filter((m) => flat.includes(m));
    log({ src: 'stub', markers, method: rq.method, url: rq.url, model: j.model, stream: j.stream, nTools: (j.tools ?? []).length, toolNames: (j.tools ?? []).map((t) => t.name), nMsgs: (j.messages ?? []).length, plan: plan && (plan.kind === 'tool' ? { tool: plan.name, input: plan.input } : { text: plan.text }), authHeaders: auth, ua: hdr['user-agent'], toolSample: undefined, body: rq.url.includes('/messages') ? undefined : body.slice(0, 600) });
    if (rq.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ input_tokens: 100 })); }
    if (rq.url.includes('/messages')) return respond(j, res, plan);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'stub: not found' }));
  });
}).listen(8080, () => log({ src: 'stub', listening: 8080 }));

const proxy = http.createServer((rq, res) => {
  log({ src: 'proxy', kind: 'http', method: rq.method, url: rq.url, verdict: 'denied' });
  res.writeHead(403); res.end('denied by pilot spike proxy');
});
proxy.on('connect', (rq, sock) => {
  log({ src: 'proxy', kind: 'connect', target: rq.url, verdict: 'denied' });
  sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
});
proxy.listen(3128, () => log({ src: 'proxy', listening: 3128 }));
