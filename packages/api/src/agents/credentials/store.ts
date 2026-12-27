import { z } from 'zod';
import type { AllMethods } from '@librechat/data-schemas';
import { decryptCredential } from '~/crypto/credentials';
import { getRunSecrets } from '~/agents/host/context';

/** The values of an agent's secrets for one tool, by the field that each one fills. */
export type AgentSecretValues = Record<string, string>;

export const agentSecretValuesSchema: z.ZodType<AgentSecretValues> = z.record(
  z.string(),
  z.string(),
);

export type AgentSecretReader = (question: {
  agentId: string;
  tool: string;
}) => Promise<AgentSecretValues | null>;

/**
 * Reads the secrets that an agent uses for a built-in tool. Nothing where there is none, or where
 * one of them has lost its value: the tool is not run with the others alone.
 */
export function createAgentSecretReader({
  findToolSecrets,
}: Pick<AllMethods, 'findToolSecrets'>): AgentSecretReader {
  return async ({ agentId, tool }) => {
    const run = getRunSecrets();
    if (run) return run.agentValues({ agentId, tool });
    const rows = await findToolSecrets({ agentId, tool });
    if (rows.length === 0 || rows.some(({ value }) => value == null)) return null;
    const values = await Promise.all(
      rows.map(async ({ field, value }) => [field, await decryptCredential(value ?? '')] as const),
    );
    return Object.fromEntries(values);
  };
}
