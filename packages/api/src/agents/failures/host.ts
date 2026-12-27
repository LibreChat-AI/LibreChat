import { ErrorTypes } from 'librechat-data-provider';
import { MCPAuthenticationRefreshError, MCPAuthenticationRejectedError } from '~/mcp/errors';
import { ResponsePersistenceError } from '../responses/persistence';
import { AttachedCodeEnvironmentApprovalError } from '../hitl/byom';
import { AgentExecutionAdmissionError } from '../remote/lifecycle';
import { ChatProjectResourcesChangedError } from '~/projects/turn';
import { AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE } from '../errors';
import { AGENT_TOOL_OPTIONS_LIMIT_EXCEEDED } from '../options';
import { AttachmentStorageError } from '~/files/encode/image';
import { isAgentAttachmentLimitError } from '../attachments';
import { CodeWorkspaceSelectionError } from '~/code/errors';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { FileInputError } from '../remote/documentUrl';
import { SdkAgentRuntimeError } from '../sdk';

/** Errors of this host whose text is written for the caller: what is wrong with the files,
 *  workspace, project, sign-in or run that the request asked for. */
const REFUSALS = [
  FileInputError,
  SdkAgentRuntimeError,
  AttachmentStorageError,
  OboTokenResolutionError,
  ResponsePersistenceError,
  OpenIDReauthRequiredError,
  CodeWorkspaceSelectionError,
  AgentExecutionAdmissionError,
  MCPAuthenticationRefreshError,
  MCPAuthenticationRejectedError,
  ChatProjectResourcesChangedError,
  AttachedCodeEnvironmentApprovalError,
];

/** The same for errors that have a code of ours but no class. */
const CODES: ReadonlySet<unknown> = new Set([
  'CODE_API_RATE_LIMITED',
  ErrorTypes.CODE_FILES_REFUSED,
  ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
  ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED,
  ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
  AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
  AGENT_TOOL_OPTIONS_LIMIT_EXCEEDED,
]);

const TYPES: ReadonlySet<unknown> = new Set(Object.values(ErrorTypes));

/** The type of an error whose message is `{"type": …}`, as a missing user key has it. The rest of
 *  such a message stays out, since only the type is known to be ours. */
function getTypedMessage({ message }: Error): string | undefined {
  if (!message.startsWith('{')) return undefined;
  try {
    const { type }: { type?: unknown } = JSON.parse(message);
    return TYPES.has(type) ? JSON.stringify({ type }) : undefined;
  } catch {
    return undefined;
  }
}

/** The text of an error that this host raised for the caller to read. `error` must not be one that
 *  a model call reported, since a provider chooses its own codes. */
export function getHostErrorMessage(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (
    isAgentAttachmentLimitError(error) ||
    REFUSALS.some((Refusal) => error instanceof Refusal) ||
    ('code' in error && CODES.has(error.code))
  ) {
    return error.message;
  }
  return getTypedMessage(error);
}
