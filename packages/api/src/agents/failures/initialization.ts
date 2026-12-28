import { ErrorTypes } from 'librechat-data-provider';
import { redactKeys } from '@librechat/data-schemas';
import type { MCPSignInFailure } from '../authority/readiness';
import type { SubmissionRefusal } from '../hooks/refusal';
import { getCodeWorkspaceSelectionErrorDetails } from '~/code/errors';
import { getMCPSignInFailure } from '../authority/readiness';
import { getChatProjectTurnFailure } from '~/projects/turn';
import { SubmissionRefusedError } from '../hooks/refusal';
import { getAgentErrorMetadata } from '../errors';
import { getHostErrorFields } from './host';

type InitializationError = {
  code?: string;
  message?: string;
  reason?: string;
};

type AgentFailure = NonNullable<ReturnType<typeof getAgentErrorMetadata>>;
type HostMark = ReturnType<typeof getHostErrorFields>;

type InitializationFailure =
  | (SubmissionRefusal & { status: number; error: string })
  | (NonNullable<ReturnType<typeof getChatProjectTurnFailure>> & HostMark)
  | (Omit<AgentFailure, 'type'> &
      ReturnType<typeof getCodeWorkspaceSelectionErrorDetails> &
      Partial<Pick<MCPSignInFailure, 'servers'>> & {
        type?: string;
        message?: string;
        error: string;
      });

/**
 * What a generation that failed before it started answers with and saves, or `null` for a failure
 * that has no status of its own. Keys are removed from whatever of the error's words is kept.
 */
export function getInitializationFailure(error: unknown): InitializationFailure | null {
  const thrown = error as (Error & InitializationError) | null | undefined;
  if (thrown?.code === ErrorTypes.RESOURCE_RECOVERY_REQUIRED) {
    return {
      status: 409,
      code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
      ...getHostErrorFields(error),
      error: redactKeys(thrown.message || 'Attached resources must be restored before retrying.'),
    };
  }

  const projectFailure = getChatProjectTurnFailure(error);
  if (projectFailure) {
    return { ...projectFailure, ...getHostErrorFields(error) };
  }

  if (error instanceof SubmissionRefusedError) {
    return { status: error.status, ...error.body, error: error.message };
  }

  const metadata = getAgentErrorMetadata(error);
  if (!metadata?.status) {
    return null;
  }
  return {
    ...metadata,
    ...getCodeWorkspaceSelectionErrorDetails(thrown),
    ...(getMCPSignInFailure(error) ?? getHostErrorFields(error)),
    error: redactKeys(thrown?.message || 'Failed to start generation'),
  };
}
