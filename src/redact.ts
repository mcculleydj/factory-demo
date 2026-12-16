export const MIN_SECRET_LENGTH = 12;

interface Secret {
  name: string;
  variants: string[];
}

function b64Variants(raw: string): string[] {
  const bytes = Buffer.from(raw, 'utf8');
  const out: string[] = [];
  // A secret embedded in a larger string base64-encodes differently depending on its
  // byte offset mod 3, so keep the part of each alignment that does not depend on neighbours.
  for (let k = 0; k < 3; k++) {
    const full = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64').replace(/=+$/, '');
    const start = Math.ceil((k * 8) / 6);
    const end = Math.floor(((k + bytes.length) * 8) / 6);
    const core = full.slice(start, end);
    if (core.length >= 8) {
      out.push(core);
      out.push(core.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  return out;
}

export function variantsOf(raw: string): string[] {
  const set = new Set<string>([
    raw,
    encodeURIComponent(raw),
    JSON.stringify(raw).slice(1, -1),
    raw.replace(/'/g, "'\\''"),
    Buffer.from(raw, 'utf8').toString('hex'),
    ...b64Variants(raw),
  ]);
  return [...set].filter((v) => v.length >= 8).sort((a, b) => b.length - a.length);
}

const GENERIC: { re: RegExp; label: string }[] = [
  { re: /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}=*/g, label: 'Bearer [REDACTED:bearer]' },
  { re: /\bsk-ant-[A-Za-z0-9_-]{8,}/g, label: '[REDACTED:anthropic-key]' },
  { re: /\bfk-[A-Za-z0-9_-]{16,}/g, label: '[REDACTED:factory-key]' },
  { re: /(x-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+\/-]{16,}/gi, label: '$1[REDACTED:api-key-header]' },
];

export class SecretRegistry {
  private secrets: Secret[] = [];

  register(name: string, value: string): void {
    if (value.length < MIN_SECRET_LENGTH) {
      throw new Error(`secret ${name} is shorter than ${MIN_SECRET_LENGTH} characters and cannot be redacted safely; refusing to use it`);
    }
    this.secrets.push({ name, variants: variantsOf(value) });
  }

  get names(): string[] {
    return this.secrets.map((s) => s.name);
  }

  /** Every string the redactor looks for, for the post-write backstop scan. */
  allVariants(): { name: string; value: string }[] {
    return this.secrets.flatMap((s) => s.variants.map((value) => ({ name: s.name, value })));
  }

  maxLen(): number {
    return Math.max(32, ...this.secrets.flatMap((s) => s.variants.map((v) => v.length)));
  }
}

export interface Match {
  start: number;
  end: number;
  replacement: string;
}

export class Redactor {
  constructor(private readonly registry: SecretRegistry) {}

  private matches(s: string): Match[] {
    const found: Match[] = [];
    for (const { name, value } of this.registry.allVariants()) {
      let from = 0;
      for (;;) {
        const at = s.indexOf(value, from);
        if (at < 0) break;
        found.push({ start: at, end: at + value.length, replacement: `[REDACTED:${name}]` });
        from = at + value.length;
      }
    }
    for (const g of GENERIC) {
      for (const m of s.matchAll(g.re)) {
        const idx = m.index ?? 0;
        found.push({ start: idx, end: idx + m[0].length, replacement: m[0].replace(g.re, g.label) });
      }
    }
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: Match[] = [];
    for (const m of found) {
      const last = merged[merged.length - 1];
      if (last && m.start < last.end) {
        if (m.end > last.end) last.end = m.end;
      } else merged.push({ ...m });
    }
    return merged;
  }

  redact(s: string): string {
    const ms = this.matches(s);
    if (ms.length === 0) return s;
    let out = '';
    let pos = 0;
    for (const m of ms) {
      out += s.slice(pos, m.start) + m.replacement;
      pos = m.end;
    }
    return out + s.slice(pos);
  }

  changed(s: string): boolean {
    return this.matches(s).length > 0;
  }

  /** Redacts a chunked stream. Holds back a tail so a secret split across chunks is still caught. */
  stream(): { push(chunk: string): string; flush(): string } {
    let buf = '';
    const tail = this.registry.maxLen();
    return {
      push: (chunk: string) => {
        buf += chunk;
        let cut = Math.max(0, buf.length - tail);
        for (const m of this.matches(buf)) if (m.start < cut && cut < m.end) cut = m.start;
        const out = this.redact(buf.slice(0, cut));
        buf = buf.slice(cut);
        return out;
      },
      flush: () => {
        const out = this.redact(buf);
        buf = '';
        return out;
      },
    };
  }
}
