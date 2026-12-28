import { AuthType } from 'librechat-data-provider';

type AuthValues = Record<string, string>;
type ToolConstructor<T> = new (fields: Record<string, unknown>) => T;

export interface AuthenticatedToolDeps {
  /** The deployment's value for each field, or else the one that the person saved. */
  loadAuthValues: (params: { userId: string; authFields: string[] }) => Promise<AuthValues>;
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * Makes a factory for a built-in tool that takes credentials. Fields can name alternates, separated
 * by `||`. `readChosen` returns the key that the agent chose for the tool, or nothing without a choice.
 */
export type AuthenticatedToolLoader = <T>(
  userId: string,
  authFields: string[],
  Tool: ToolConstructor<T>,
  options?: Record<string, unknown>,
  readChosen?: (authFields: string[]) => Promise<AuthValues | undefined>,
) => () => Promise<T>;

export function createAuthenticatedToolLoader({
  loadAuthValues,
  env,
}: AuthenticatedToolDeps): AuthenticatedToolLoader {
  const isDeployed = (field: string): boolean => {
    const value = env[field]?.trim();
    return !!value && value !== AuthType.USER_PROVIDED;
  };

  return (userId, authFields, Tool, options = {}, readChosen) =>
    async () => {
      const chosen = await readChosen?.(authFields);
      const values = chosen ?? (await loadAuthValues({ userId, authFields }));
      /** A chosen key is never the deployment's, so an address in it counts as one from outside. */
      const userProvidedAuthFields = new Set(
        authFields
          .flatMap((authField) => authField.split('||'))
          .filter((field) => chosen != null || !isDeployed(field)),
      );
      return new Tool({ ...options, ...values, userId, userProvidedAuthFields });
    };
}
