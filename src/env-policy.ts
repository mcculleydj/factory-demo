export type RunMode = 'real' | 'smoke';

/**
 * FACTORY_API_BASE_URL (and any FACTORY_API_BASE_URL* variable) redirects droid's identity,
 * policy and billing calls. It exists for stub runs only. A real run that carries it anywhere,
 * in the host environment or in what we would pass to the container, fails closed.
 */
const FORBIDDEN_IN_REAL = /^FACTORY_API_BASE_URL/i;

export interface EnvPolicyInput {
  mode: RunMode;
  /** Variables the adapter sets on the agent process. */
  specEnv: Record<string, string>;
  /** Names of credential variables passed by name from the host. */
  secretEnv: string[];
  hostEnv: NodeJS.ProcessEnv;
  /** Variable names baked into the image. A task image must not smuggle in a stub endpoint either. */
  imageEnv?: string[];
}

export function checkEnvPolicy(i: EnvPolicyInput): string[] {
  const problems: string[] = [];
  if (i.mode === 'real') {
    const where: [string, string[]][] = [
      ['the host environment', Object.keys(i.hostEnv)],
      ['the agent environment', Object.keys(i.specEnv)],
      ['the credential names', i.secretEnv],
      ['the image environment', i.imageEnv ?? []],
    ];
    for (const [label, names] of where) {
      for (const n of names) if (FORBIDDEN_IN_REAL.test(n)) problems.push(`${n} is set in ${label}; it is for stub and smoke runs only`);
    }
  }
  for (const n of i.secretEnv) {
    if (n in i.specEnv) problems.push(`${n} is listed both as a credential and as plain environment`);
  }
  return problems;
}
