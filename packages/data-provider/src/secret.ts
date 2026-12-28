import { isAxiosError } from 'axios';
import type { AgentSecretRefusal } from './types/agents';

const REFUSALS: Record<AgentSecretRefusal, true> = {
  agent_not_found: true,
  secret_not_found: true,
  secrets_disabled: true,
  invalid_request: true,
  invalid_name: true,
  invalid_value: true,
  invalid_hosts: true,
  invalid_tool: true,
  hosts_needed: true,
  note_too_long: true,
  name_taken: true,
  too_many_secrets: true,
  values_too_long: true,
  value_needed: true,
  internal_error: true,
};

const isRefusal = (code: unknown): code is AgentSecretRefusal =>
  typeof code === 'string' && Object.keys(REFUSALS).includes(code);

/** Why a request about a secret failed. It holds nothing of what was sent. */
export class AgentSecretError extends Error {
  readonly code: AgentSecretRefusal;
  constructor(code: AgentSecretRefusal) {
    super(code);
    this.name = 'AgentSecretError';
    this.code = code;
  }
}

/** A failed request keeps its body, and with it the value, so only the code goes further. */
export function failSecretRequest(error: unknown): never {
  const code: unknown = isAxiosError(error) ? error.response?.data?.code : undefined;
  throw new AgentSecretError(isRefusal(code) ? code : 'internal_error');
}
