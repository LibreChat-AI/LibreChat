import { ToolInputError } from '~/tools/format';

export const agentCredentialErrorCodes = [
  'key_needed',
  'key_unreadable',
  'keys_disabled',
  'server_changed',
  'server_not_allowed',
] as const;
export type AgentCredentialErrorCode = (typeof agentCredentialErrorCodes)[number];

const MESSAGES: Record<AgentCredentialErrorCode, string> = {
  key_needed:
    'This tool uses a secret of the agent that has no value. Someone who can edit the agent has to add it under Secrets in the Agent Builder.',
  key_unreadable: "The agent's secret for this tool could not be read. Try again later.",
  keys_disabled:
    'This tool uses a secret of the agent, and agent secrets are turned off on this server.',
  server_changed:
    "This server's address or headers have changed since the agent's secret was switched on for it. Someone who can edit the agent has to switch it on again.",
  server_not_allowed: 'This server cannot be used with a secret of the agent.',
};

/** Why a tool that uses a secret of the agent does not run. Its text goes to the model. */
export class AgentCredentialError extends ToolInputError {
  readonly code: AgentCredentialErrorCode;
  constructor(code: AgentCredentialErrorCode) {
    super(MESSAGES[code]);
    Object.setPrototypeOf(this, AgentCredentialError.prototype);
    this.name = 'AgentCredentialError';
    this.code = code;
  }
}
