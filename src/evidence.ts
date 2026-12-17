import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git } from './exec.js';
import { Redactor, SecretRegistry } from './redact.js';

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Results can contain customer source, so the harness refuses to write them anywhere git
 * would pick them up. Outside a git repository there is nothing to commit, so it is allowed.
 * The probes are ordinary file names at the depths the harness really writes, and nothing
 * under the directory may already be tracked.
 */
export async function assertResultsIgnored(dir: string): Promise<void> {
  const abs = path.resolve(dir);
  mkdirSync(abs, { recursive: true });
  const inRepo = await git(['rev-parse', '--is-inside-work-tree'], { cwd: abs });
  if (inRepo.code !== 0) return;
  const probes = ['result.json', 'run/task/agent/attempt-1/agent.patch', 'run/task/agent/attempt-1/tests/regression.json'].map((p) => path.join(abs, p));
  let allIgnored = true;
  for (const p of probes) {
    if ((await git(['check-ignore', '-q', '--no-index', p], { cwd: abs })).code !== 0) allIgnored = false;
  }
  if (!allIgnored) {
    throw new Error(`refusing to write results: ${abs} is inside a git repository but is not ignored. Add it to .gitignore first.`);
  }
  const tracked = await git(['ls-files', '--', abs], { cwd: abs });
  if (tracked.stdout.trim()) {
    throw new Error(`refusing to write results: ${abs} already contains files tracked by git (${tracked.stdout.trim().split('\n')[0]})`);
  }
}

export interface BackstopHit {
  file: string;
  secret: string;
}

/** The only code that writes under the results directory. Everything passes through the redactor. */
export class EvidenceWriter {
  readonly redactor: Redactor;
  readonly root: string;

  constructor(
    root: string,
    private readonly registry: SecretRegistry,
  ) {
    this.root = path.resolve(root);
    this.redactor = new Redactor(registry);
  }

  private resolve(rel: string): string {
    const abs = path.resolve(this.root, rel);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) throw new Error(`evidence path escapes the results directory: ${rel}`);
    mkdirSync(path.dirname(abs), { recursive: true });
    // Containment above is lexical. Refuse any link on the way so a write cannot land elsewhere.
    let cur = this.root;
    for (const seg of path.relative(this.root, abs).split(path.sep)) {
      cur = path.join(cur, seg);
      if (isLink(cur)) throw new Error(`evidence path crosses a symbolic link: ${rel}`);
    }
    return abs;
  }

  /** Returns true if redaction changed the content. */
  writeText(rel: string, content: string): boolean {
    const clean = this.redactor.redact(content);
    writeFileSync(this.resolve(rel), clean);
    return clean !== content;
  }

  writeJson(rel: string, value: unknown): void {
    this.writeText(rel, JSON.stringify(value, null, 2) + '\n');
  }

  appendStream(rel: string): { write(chunk: string): void; end(): void } {
    const abs = this.resolve(rel);
    writeFileSync(abs, '');
    const s = this.redactor.stream();
    return {
      write: (chunk) => {
        const out = s.push(chunk);
        if (out) appendFileSync(abs, out);
      },
      end: () => {
        const out = s.flush();
        if (out) appendFileSync(abs, out);
      },
    };
  }

  /** Second line of defence: look for any registered secret form in everything written. */
  backstopScan(): BackstopHit[] {
    const hits: BackstopHit[] = [];
    const variants = this.registry.allVariants().map((v) => ({ name: v.name, bytes: Buffer.from(v.value, 'utf8') }));
    const walk = (dir: string) => {
      for (const e of readdirSync(dir)) {
        const p = path.join(dir, e);
        const st = lstatSync(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(p);
        else {
          const data = readFileSync(p);
          for (const v of variants) if (data.includes(v.bytes)) hits.push({ file: path.relative(this.root, p), secret: v.name });
        }
      }
    };
    walk(this.root);
    return hits;
  }

  scrubFile(rel: string): void {
    const abs = this.resolve(rel);
    writeFileSync(abs, this.redactor.redact(readFileSync(abs, 'utf8')));
  }
}
