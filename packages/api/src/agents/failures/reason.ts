import { ErrorTypes, ViolationTypes } from 'librechat-data-provider';
import type {
  ChannelRunFailureCode,
  ScheduleMCPOutcome,
  ScheduleMCPStatus,
} from 'librechat-data-provider';
import {
  isStepLimitError,
  AgentRunBalanceError,
  AgentModelPolicyError,
  getLangChainErrorCode,
  getModelStreamFailure,
} from '../errors';
import {
  BACKGROUND_SIGN_IN_REQUIRED_CODE,
  BackgroundSignInRequiredError,
} from '~/auth/background/errors';
import { preflightCode, mcpFailure, MCPRefusal } from '../authority/readiness';
import { getContentFilterError } from '~/middleware/contentFilter';
import { SubmissionRefusedError } from '../hooks/refusal';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { isMCPInitializationError } from '~/mcp/errors';
import { getProviderStatus } from '~/utils/errors';
import { isProviderRateLimit } from './sentence';

const TOOL_FAILURES: Record<Exclude<ScheduleMCPStatus, 'ready'>, ChannelRunFailureCode> = {
  mcp_reauth_required: 'tool_sign_in',
  mcp_configuration_missing: 'tool_missing',
  mcp_permission_denied: 'tool_denied',
  mcp_unavailable: 'tool_unavailable',
};

/** A server that exchanges the person's company sign-in, in a run that carries none. */
const COMPANY_SIGN_IN = 'tool_company_sign_in';

const lacksSignIn = ({ detail, reason }: ScheduleMCPOutcome): boolean =>
  reason ? reason === 'provider_missing' : detail === 'unattended_auth_required';

/** The reason the worst of the MCP servers a run went without, or would have, stands for. */
export function getToolFailure(outcomes: ScheduleMCPOutcome[]): ChannelRunFailureCode {
  const status = preflightCode(outcomes);
  const worst = outcomes.filter((outcome) => outcome.status === status);
  if (worst.length > 0 && worst.every(({ signedOut }) => signedOut))
    return BACKGROUND_SIGN_IN_REQUIRED_CODE;
  return worst.length > 0 && worst.every(lacksSignIn) ? COMPANY_SIGN_IN : TOOL_FAILURES[status];
}

function getServerFailure(error: unknown): ChannelRunFailureCode {
  if (error instanceof OboTokenResolutionError) {
    if (error.reason === 'setup_required') return 'tool_denied';
    if (error.reason === 'missing_upstream_token' || error.reason === 'missing_upstream_provider')
      return COMPANY_SIGN_IN;
  }
  return TOOL_FAILURES[mcpFailure({ error }).status];
}

/** The errors LibreChat throws as `{"type": ...}` that a person can act on. */
const TYPED_FAILURES: ReadonlyMap<string, ChannelRunFailureCode> = new Map<
  string,
  ChannelRunFailureCode
>([
  [ErrorTypes.NO_USER_KEY, 'user_key'],
  [ErrorTypes.EXPIRED_USER_KEY, 'user_key'],
  [ErrorTypes.INVALID_USER_KEY, 'user_key'],
  [ErrorTypes.INPUT_LENGTH, 'input_too_long'],
  [ErrorTypes.MODEL_NOT_FOUND, 'model_unavailable'],
  [ViolationTypes.TOKEN_BALANCE, 'insufficient_quota'],
]);

function typedFailure(error: unknown): ChannelRunFailureCode | undefined {
  if (!(error instanceof Error)) return undefined;
  const { message } = error;
  if (typeof message !== 'string') return undefined;
  const bare = TYPED_FAILURES.get(message);
  if (bare || !message.startsWith('{')) return bare;
  try {
    const parsed: { type?: unknown } | null = JSON.parse(message);
    return typeof parsed?.type === 'string' ? TYPED_FAILURES.get(parsed.type) : undefined;
  } catch {
    return undefined;
  }
}

function providerFailure(upstream: object): ChannelRunFailureCode | undefined {
  const status = getProviderStatus(upstream);
  if (status === 401 || status === 403) return 'model_sign_in';
  if (status === 404 || getLangChainErrorCode(upstream) === 'MODEL_NOT_FOUND')
    return 'model_unavailable';
  if (status === 413 || (upstream as { code?: unknown }).code === 'context_length_exceeded')
    return 'input_too_long';
  if (isProviderRateLimit(upstream) || (status != null && status >= 500)) return 'model_busy';
  return getModelStreamFailure(upstream) ? 'model_busy' : undefined;
}

/**
 * The one place that decides why a run failed, from the error itself. LibreChat's own refusals
 * come first; the model provider's answer, `upstream`, decides the rest. Nothing means unknown.
 */
export function getRunFailureReason(
  error: unknown,
  upstream?: object | null,
): ChannelRunFailureCode | undefined {
  if (error instanceof MCPRefusal) return getToolFailure(error.outcomes);
  /** A run that is not strict ends with the server's own error; its state is judged the same. */
  if (error instanceof BackgroundSignInRequiredError) return error.code;
  if (isMCPInitializationError(error)) return getServerFailure(error);
  if (error instanceof SubmissionRefusedError) return error.body.code;
  if (error instanceof AgentRunBalanceError) return 'insufficient_quota';
  if (error instanceof AgentModelPolicyError) return 'model_unavailable';
  if (getContentFilterError(error)) return 'content_blocked';
  if (isStepLimitError(error)) return 'step_limit';
  if (error instanceof Error && error.name === 'TimeoutError') return 'timed_out';
  return typedFailure(error) ?? (upstream ? providerFailure(upstream) : undefined);
}
