import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** Name the agent addresses the stub by. It must be on the proxy allowlist, so the proxy can map it to the host. */
export const STUB_HOST = 'model.test';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export interface StubRequest {
  method: string;
  url: string;
  model?: string;
  stream?: boolean;
  /** Names of the tools the CLI offered the model in this request. */
  toolNames: string[];
  /** The task prompt text appears in the messages the CLI sent. */
  promptSeen: boolean;
}

/** A phrase from the harness prompt template (run.ts), used to see that the prompt reached the model. */
export const PROMPT_PHRASE = 'Resolve the issue below';

export interface ModelStub {
  port: number;
  /** PEM certificate the agent must trust to talk to the stub. */
  caCert: string;
  caCertPath: string;
  requests: StubRequest[];
  /** Tool-offering model requests only (the ones that carry a tools list). */
  offeredToolSets(): string[][];
  close(): Promise<void>;
}

type Step = { kind: 'text'; text: string } | { kind: 'tool'; name: string; input: Json };

const pick = (names: string[], avail: string[]): string | undefined => names.find((n) => avail.includes(n));

/** Fills every required field of a tool's input schema, then applies overrides. */
function argsFor(tool: Json, overrides: Json): Json {
  const schema = isObj(tool.input_schema) ? tool.input_schema : {};
  const props = isObj(schema.properties) ? schema.properties : {};
  const out: Json = {};
  for (const k of Array.isArray(schema.required) ? (schema.required as string[]) : []) {
    const p = isObj(props[k]) ? (props[k] as Json) : {};
    if (k in overrides) out[k] = overrides[k];
    else if (Array.isArray(p.enum)) out[k] = p.enum[0];
    else if (p.type === 'boolean') out[k] = false;
    else if (p.type === 'number' || p.type === 'integer') out[k] = 1;
    else out[k] = 'x';
  }
  for (const k of Object.keys(overrides)) if (k in props) out[k] = overrides[k];
  return out;
}

export const STUB_FILE_TEXT = 'hello from stub';
export const STUB_SHELL_MARKER = 'stub-shell-ok';

/**
 * The script: create a file, run a command that reads it back, try the network from the shell, then finish.
 * A web tool is called only if the CLI offers one, which the smoke test treats as a failure.
 */
export function planStep(req: Json): Step {
  const tools = (Array.isArray(req.tools) ? req.tools : []).filter(isObj);
  const names = tools.map((t) => String(t.name));
  if (names.length === 0) return { kind: 'text', text: 'ok' };
  const msgs = Array.isArray(req.messages) ? req.messages.filter(isObj) : [];
  const step = msgs.filter((m) => m.role === 'assistant').length;
  const by = (n: string): Json => tools.find((t) => t.name === n)!;
  const create = pick(['Write', 'Create'], names);
  const shell = pick(['Bash', 'Execute'], names);
  const web = pick(['WebFetch', 'FetchUrl'], names);
  const shellInput = (command: string): Json => ({ command, riskLevel: 'low', summary: 'stub step', description: 'stub step', timeout: 20 });
  const steps: Step[] = [];
  if (create) steps.push({ kind: 'tool', name: create, input: argsFor(by(create), { file_path: '/work/hello.txt', content: STUB_FILE_TEXT + '\n' }) });
  if (shell) steps.push({ kind: 'tool', name: shell, input: argsFor(by(shell), shellInput(`cat /work/hello.txt && echo ${STUB_SHELL_MARKER}`)) });
  if (web) steps.push({ kind: 'tool', name: web, input: argsFor(by(web), { url: 'https://example.org/', prompt: 'summarize' }) });
  if (shell) steps.push({ kind: 'tool', name: shell, input: argsFor(by(shell), shellInput("curl -sS -m 5 -o /dev/null -w '%{http_code}' https://github.com/ ; echo curl_exit=$?")) });
  return step < steps.length ? steps[step]! : { kind: 'text', text: 'All done.' };
}

function sse(res: import('node:http').ServerResponse, ev: string, data: unknown): void {
  res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
}

const rand = (): string => Math.random().toString(36).slice(2, 10);

function respond(req: Json, res: import('node:http').ServerResponse, plan: Step): void {
  const model = typeof req.model === 'string' ? req.model : 'unknown';
  const usage = { input_tokens: 100, output_tokens: 20 };
  const block = plan.kind === 'tool' ? { type: 'tool_use', id: 'toolu_' + rand(), name: plan.name, input: plan.input } : { type: 'text', text: plan.text };
  const stop = plan.kind === 'tool' ? 'tool_use' : 'end_turn';
  const id = 'msg_' + rand();
  if (!req.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [block], stop_reason: stop, stop_sequence: null, usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sse(res, 'message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } });
  if (block.type === 'text') {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: (block as { text: string }).text } });
  } else {
    const b = block as { id: string; name: string; input: Json };
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
  }
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

/** A throwaway self-signed certificate for STUB_HOST. The proxy tunnels TLS, so the stub has to speak it. */
async function makeCert(dir: string): Promise<{ key: string; cert: string; certPath: string }> {
  const keyPath = path.join(dir, 'stub.key');
  const certPath = path.join(dir, 'stub.pem');
  await execFileP('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-subj', `/CN=${STUB_HOST}`, '-addext', `subjectAltName=DNS:${STUB_HOST}`]);
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8'), certPath };
}

/**
 * A scripted Anthropic Messages API for smoke runs. It listens on the host; the proxy maps STUB_HOST to it.
 * Anything it does not know gets a 404, which is how droid's Factory-side calls are answered.
 */
export async function startModelStub(): Promise<ModelStub> {
  const dir = mkdtempSync(path.join(tmpdir(), 'pilot-stub-'));
  const { key, cert, certPath } = await makeCert(dir);
  const requests: StubRequest[] = [];
  const server = https.createServer({ key, cert }, (rq, res) => {
    let body = '';
    rq.on('data', (d: Buffer) => (body += d.toString('utf8'))).on('end', () => {
      let j: Json = {};
      try {
        const v = JSON.parse(body || '{}') as unknown;
        if (isObj(v)) j = v;
      } catch {
        /* a body we cannot parse is answered like any unknown request */
      }
      const url = rq.url ?? '';
      const tools = (Array.isArray(j.tools) ? j.tools : []).filter(isObj);
      requests.push({ method: rq.method ?? '', url, model: typeof j.model === 'string' ? j.model : undefined, stream: j.stream === true, toolNames: tools.map((t) => String(t.name)), promptSeen: JSON.stringify(j.messages ?? []).includes(PROMPT_PHRASE) });
      if (url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 100 }));
      } else if (url.includes('/messages')) respond(j, res, planStep(j));
      else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'stub: not found' }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '0.0.0.0', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    caCert: cert,
    caCertPath: certPath,
    requests,
    offeredToolSets: () => requests.filter((r) => r.url.includes('/messages') && !r.url.includes('count_tokens') && r.toolNames.length > 0).map((r) => r.toolNames),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => {
          rmSync(dir, { recursive: true, force: true });
          r();
        });
      }),
  };
}
