import type { AgentKeyChoice } from 'librechat-data-provider';
import { ToolInputError } from '~/tools/format';

export const agentCredentialErrorCodes = [
  'key_needed',
  'key_unreadable',
  'keys_disabled',
  'server_changed',
  'server_not_allowed',
] as const;
export type AgentCredentialErrorCode = (typeof agentCredentialErrorCodes)[number];

const MESSAGES: Record<AgentCredentialErrorCode, Record<AgentKeyChoice, string>> = {
  key_needed: {
    agent:
      'This tool uses a key of the agent, and none is saved. Someone who can edit the agent has to add it in the Agent Builder.',
    user: "This tool uses the key of the person who runs the agent, and they haven't saved one.",
  },
  key_unreadable: {
    agent: "The agent's key for this tool could not be read. Try again later.",
    user: 'The key this person saved for the tool could not be read. Try again later.',
  },
  keys_disabled: {
    agent: 'This tool uses a key of the agent, and agent keys are turned off on this server.',
    user: 'This tool uses a key chosen by the agent, and agent keys are turned off on this server.',
  },
  server_changed: {
    agent:
      "This server's address or headers have changed since the key of the agent was saved. Someone who can edit the agent has to save the key again.",
    user: 'This server has changed since the key was saved. Save it again.',
  },
  server_not_allowed: {
    agent: 'This server cannot be used with a key of the agent.',
    user: 'This server cannot be used with a saved key.',
  },
};

/** Why a tool with a chosen key does not run. Its text goes to the model. */
export class AgentCredentialError extends ToolInputError {
  readonly code: AgentCredentialErrorCode;
  constructor(code: AgentCredentialErrorCode, choice: AgentKeyChoice) {
    super(MESSAGES[code][choice]);
    Object.setPrototypeOf(this, AgentCredentialError.prototype);
    this.name = 'AgentCredentialError';
    this.code = code;
  }
}
