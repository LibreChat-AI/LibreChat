import { z } from 'zod';
import type { AgentSecretKey, AllMethods } from '@librechat/data-schemas';
import type { CredentialWriteFormat } from '~/crypto/credentials';
import { decryptCredential, encryptCredential } from '~/crypto/credentials';
import { getRunSecrets } from '~/agents/host/context';

export type AgentSecretValues = Record<string, string>;

export const agentSecretValuesSchema: z.ZodType<AgentSecretValues> = z.record(
  z.string(),
  z.string(),
);

/** All fields of a key are sealed together, so a stored key is always one that was saved as a whole. */
export const sealAgentSecret = (
  values: AgentSecretValues,
  format?: CredentialWriteFormat,
): Promise<string> => encryptCredential(JSON.stringify(values), format);

export type AgentSecretReader = (key: AgentSecretKey) => Promise<AgentSecretValues | null>;

/** Reads the key saved for an agent's tool. The web process does so for a run. */
export function createAgentSecretReader({
  findAgentSecretValue,
}: Pick<AllMethods, 'findAgentSecretValue'>): AgentSecretReader {
  return async ({ agentId, slot }) => {
    const secrets = getRunSecrets();
    if (secrets) return secrets.agentValues({ agentId, slot });
    const sealed = await findAgentSecretValue({ agentId, slot });
    if (sealed == null) return null;
    return agentSecretValuesSchema.parse(JSON.parse(await decryptCredential(sealed)));
  };
}
