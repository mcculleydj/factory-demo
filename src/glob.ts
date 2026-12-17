/**
 * Small glob matcher: `**`, `*`, `?`, `{a,b}`. A pattern without a slash matches the
 * basename at any depth; a pattern ending in `/` matches everything under that directory.
 */
export function globToRegExp(glob: string): RegExp {
  let g = glob;
  const dirOnly = g.endsWith('/');
  if (dirOnly) g = g.slice(0, -1);
  const anywhere = !g.includes('/');
  let re = '';
  let i = 0;
  let braces = 0;
  while (i < g.length) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      re += '[^/]';
      i += 1;
    } else if (c === '{') {
      braces += 1;
      re += '(?:';
      i += 1;
    } else if (c === '}' && braces > 0) {
      braces -= 1;
      re += ')';
      i += 1;
    } else if (c === ',' && braces > 0) {
      re += '|';
      i += 1;
    } else {
      re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  const prefix = anywhere ? '(?:.*/)?' : '';
  const suffix = dirOnly ? '/.*' : '(?:/.*)?';
  // The 's' flag matters: a path may contain a newline, which '.' would not match, letting it slip past a protected directory.
  return new RegExp('^' + prefix + re + suffix + '$', 's');
}

export function matchesAny(file: string, globs: readonly string[]): boolean {
  const f = file.replace(/^\.\//, '');
  return globs.some((g) => globToRegExp(g).test(f));
}

export function filterByGlobs(files: readonly string[], globs: readonly string[]): string[] {
  return files.filter((f) => matchesAny(f, globs));
}
