// Differential check for the "c.header() after the body was read" ticket.
//
// Scenarios are generated from the public Context API described in the docs (c.header, c.status,
// c.redirect, c.text/json, assigning c.res) combined with the ways a response body can be consumed
// by a middleware (text(), json(), arrayBuffer(), clone().text(), locking via getReader()).
// Nothing here is derived from any patch. There is no independent oracle for this behavior.
//
// Outcome: JSON of status, sorted headers and body text, or the error thrown to the error handler.
import { Hono } from '/work/src/index'

type Ctx = any

const seed = Number(process.env.PILOT_DIFF_SEED ?? '13')
// mulberry32: a small deterministic PRNG, so the run repeats exactly.
let state = seed >>> 0
const rand = (): number => {
  state = (state + 0x6d2b79f5) >>> 0
  let t = state
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!

const OPS: Record<string, (c: Ctx) => Promise<void> | void> = {
  text: async (c) => {
    await c.res.text()
  },
  json: async (c) => {
    await c.res.json()
  },
  buf: async (c) => {
    await c.res.arrayBuffer()
  },
  cloneText: async (c) => {
    await c.res.clone().text()
  },
  lock: (c) => {
    c.res.body?.getReader()
  },
  hset: (c) => c.header('x-a', '1'),
  happend: (c) => c.header('x-a', '2', { append: true }),
  hdel: (c) => c.header('x-a', undefined),
  hct: (c) => c.header('content-type', 'text/x-custom'),
  status: (c) => c.status(201),
  redirect: (c) => {
    c.redirect('/there')
  },
  setText: (c) => {
    c.res = c.text('alternative response')
  },
  setJson: (c) => {
    c.res = c.json({ alt: true }, 202)
  },
  setRaw: (c) => {
    c.res = new Response('raw', { status: 203, headers: { 'x-r': '1' } })
  },
  setRedirect: (c) => {
    c.res = c.redirect('/there', 301)
  },
  setNullBody: (c) => {
    c.res = c.body(null, 204)
  },
}
const OP_NAMES = Object.keys(OPS)

const HANDLERS: Record<string, (c: Ctx) => Response | Promise<Response>> = {
  text: (c) => c.text('ok'),
  json: (c) => c.json({ ok: true }),
  empty: (c) => c.body(null, 204),
  html: (c) => c.html('<p>ok</p>'),
  headered: (c) => {
    c.header('x-h', 'handler')
    return c.text('ok', 200, { 'x-h2': 'two' })
  },
  raw: () => new Response('raw handler', { status: 200, headers: { 'x-raw': '1' } }),
  redirect: (c) => c.redirect('/elsewhere'),
}
const HANDLER_NAMES = Object.keys(HANDLERS)

interface Scenario {
  handler: string
  pre: string[]
  post: string[][] // one op list per middleware layer, innermost first
}

const describe = (s: Scenario): string => `handler=${s.handler} pre=[${s.pre.join(',')}] post=${s.post.map((p) => '[' + p.join(',') + ']').join('')}`

async function evaluate(s: Scenario): Promise<string> {
  const app = new Hono()
  s.post.forEach((ops, layer) => {
    app.use('*', async (c, next) => {
      if (layer === 0) for (const p of s.pre) await OPS[p]!(c)
      await next()
      for (const o of ops) await OPS[o]!(c)
    })
  })
  // Middleware registered first runs outermost, so layer 0 above is the outermost; that is fine for a fixed scenario.
  app.get('*', (c) => HANDLERS[s.handler]!(c))
  app.onError((e, c) => c.text(`ERR ${(e as Error).name}: ${(e as Error).message}`, 500))
  try {
    const res = await app.request('http://localhost/')
    const headers = [...res.headers.entries()].filter(([k]) => k !== 'content-length').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return JSON.stringify({ status: res.status, headers, body: await res.text() })
  } catch (e) {
    return `THROW ${(e as Error).name}: ${(e as Error).message}`
  }
}

function* scenarios(): Generator<Scenario> {
  // The ticket's own scenario first.
  yield { handler: 'text', pre: [], post: [['text', 'hset', 'setText']] }
  // Every sequence of up to three post-next operations after each handler.
  for (const handler of HANDLER_NAMES) {
    yield { handler, pre: [], post: [[]] }
    for (const a of OP_NAMES) {
      yield { handler, pre: [], post: [[a]] }
      for (const b of OP_NAMES) {
        yield { handler, pre: [], post: [[a, b]] }
        for (const c of OP_NAMES) yield { handler, pre: [], post: [[a, b, c]] }
      }
    }
  }
  // Longer random sequences, pre-next header calls, and two stacked middleware layers.
  for (let i = 0; i < 4000; i++) {
    const n = 4 + Math.floor(rand() * 3)
    yield { handler: pick(HANDLER_NAMES), pre: rand() < 0.3 ? [pick(['hset', 'happend', 'hct'])] : [], post: [Array.from({ length: n }, () => pick(OP_NAMES))] }
  }
  for (let i = 0; i < 4000; i++) {
    const layer = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(OP_NAMES))
    yield { handler: pick(HANDLER_NAMES), pre: [], post: [layer(), layer()] }
  }
}

const seen = new Set<string>()
const out: string[] = []
for (const s of scenarios()) {
  const input = describe(s)
  if (seen.has(input)) continue
  seen.add(input)
  out.push(JSON.stringify({ input, outcome: await evaluate(s) }))
  if (out.length >= 500) {
    process.stdout.write(out.join('\n') + '\n')
    out.length = 0
  }
}
if (out.length) process.stdout.write(out.join('\n') + '\n')
