import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git } from './exec.js';
import { Redactor, SecretRegistry } from './redact.js';

/**
 * Results can contain customer source, so the harness refuses to write them anywhere git
 * would pick them up. Outside a git repository there is nothing to commit, so it is allowed.
 */
export async function assertResultsIgnored(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const inRepo = await git(['rev-parse', '--is-inside-work-tree'], { cwd: dir });
  if (inRepo.code !== 0) return;
  const ignored = await git(['check-ignore', '-q', '--no-index', path.join(dir, '.pilot-probe')], { cwd: dir });
  if (ignored.code !== 0) {
    throw new Error(`refusing to write results: ${dir} is inside a git repository but is not ignored. Add it to .gitignore first.`);
  }
}

export interface BackstopHit {
  file: string;
  secret: string;
}

/** The only code that writes under the results directory. Everything passes through the redactor. */
export class EvidenceWriter {
  readonly redactor: Redactor;

  constructor(
    readonly root: string,
    private readonly registry: SecretRegistry,
  ) {
    this.redactor = new Redactor(registry);
  }

  private resolve(rel: string): string {
    const abs = path.resolve(this.root, rel);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) throw new Error(`evidence path escapes the results directory: ${rel}`);
    mkdirSync(path.dirname(abs), { recursive: true });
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
    const variants = this.registry.allVariants();
    const walk = (dir: string) => {
      for (const e of readdirSync(dir)) {
        const p = path.join(dir, e);
        if (statSync(p).isDirectory()) walk(p);
        else {
          const data = readFileSync(p).toString('latin1');
          for (const v of variants) if (data.includes(v.value)) hits.push({ file: path.relative(this.root, p), secret: v.name });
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
