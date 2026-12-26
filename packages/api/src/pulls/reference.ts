const TOKEN_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

type Env = Readonly<Record<string, string | undefined>>;

/** Resolves `${NAME}` against the environment; the config never holds the token itself. */
export function resolveTokenReference(reference: string | undefined, env: Env): string | null {
  const name = reference == null ? undefined : TOKEN_REFERENCE.exec(reference)?.[1];
  if (name == null) return null;
  return env[name]?.trim() || null;
}

/** `env` as if every variable the `references` name were set, to ask only what is configured. */
export function assumeReferences(env: Env, references: readonly (string | undefined)[]): Env {
  const assumed: Record<string, string | undefined> = { ...env };
  for (const reference of references) {
    const name = reference == null ? undefined : TOKEN_REFERENCE.exec(reference)?.[1];
    if (name != null) assumed[name] = env[name]?.trim() || 'configured';
  }
  return assumed;
}
