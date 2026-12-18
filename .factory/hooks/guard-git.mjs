#!/usr/bin/env node
// PreToolUse hook for Execute. Blocks git commands that stage results/ or .env files,
// or that force-add anything. It guards against mistakes; .gitignore is the real protection.
// Exit 2 blocks the call and shows stderr to the agent. Any other outcome allows it.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SAFE_ENV_SUFFIX = /\.(example|sample|template)$/;

export function check(command) {
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, ''));
    if (tokens[0] !== 'git') continue;
    let i = 1;
    while (i < tokens.length && tokens[i].startsWith('-')) i += tokens[i] === '-C' || tokens[i] === '-c' ? 2 : 1;
    if (!['add', 'stage'].includes(tokens[i])) continue;
    const args = tokens.slice(i + 1);
    const force = args.some((a) => a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
    if (force) return 'git add -f can stage ignored files such as results/ and .env. Add specific tracked-safe paths without -f.';
    for (const a of args) {
      if (a.startsWith('-')) continue;
      const parts = a.split('/');
      if (parts.includes('results')) return `Refusing to stage ${a}: results/ must never be committed.`;
      if (parts.some((p) => (p === '.env' || p.startsWith('.env.')) && !SAFE_ENV_SUFFIX.test(p))) {
        return `Refusing to stage ${a}: .env files must never be committed.`;
      }
    }
  }
  return null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let command = '';
  try {
    command = JSON.parse(readFileSync(0, 'utf8'))?.tool_input?.command ?? '';
  } catch {
    process.exit(0);
  }
  const reason = typeof command === 'string' ? check(command) : null;
  if (reason) {
    process.stderr.write(`${reason}\n`);
    process.exit(2);
  }
}
