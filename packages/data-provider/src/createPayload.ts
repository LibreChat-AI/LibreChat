import type * as t from './types';
import { encodePathSegment } from './api-endpoints';
import { EndpointURLs } from './config';
import * as s from './schemas';

/** Resolves the browser's IANA timezone so the server can localize prompt variables. */
function getUserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The route a turn for an agents-route endpoint is posted to. Custom endpoint names are
 * user-defined and may contain `/`, which would otherwise split into extra path segments and
 * miss the `/:endpoint` route.
 */
export const generationServer = (endpoint: string): string =>
  `${EndpointURLs[s.EModelEndpoint.agents]}/${encodePathSegment(endpoint)}`;

export default function createPayload(submission: t.TSubmission) {
  const {
    isEdited,
    addedConvo,
    userMessage,
    isContinued,
    isTemporary,
    isRegenerate,
    compact,
    conversation,
    editedContent,
    ephemeralAgent,
    endpointOption,
    manualSkills,
    codeApprovalMode,
    codeEnvironmentMode,
    codeWorkspaces,
    clientRequestId,
    recoverySteerId,
    expectedPredecessorCreatedAt,
    sendUnchecked,
  } = submission;
  const { conversationId } = s.tConvoUpdateSchema.parse(conversation);
  const { endpoint } = endpointOption;
  if (
    !endpoint ||
    s.isRetiredEndpoint(endpoint) ||
    s.isRetiredEndpoint(endpointOption.endpointType)
  ) {
    throw new Error('Unsupported generation endpoint');
  }
  const server = generationServer(endpoint);

  const payload: t.TPayload = {
    ...userMessage,
    ...endpointOption,
    endpoint,
    addedConvo,
    isTemporary,
    /** A compaction borrows the regenerate shape client-side only: the server
     *  must see it as a compaction, never as a regenerated user turn. */
    isRegenerate: compact === true ? undefined : isRegenerate,
    ...(compact === true && { compact: true }),
    editedContent,
    ...(isEdited && { isEdited: true }),
    conversationId,
    isContinued: !!(isEdited && isContinued),
    ephemeralAgent,
    manualSkills,
    codeApprovalMode,
    codeEnvironmentMode,
    codeWorkspaces,
    timezone: getUserTimezone(),
    clientRequestId,
    recoverySteerId,
    expectedPredecessorCreatedAt,
    ...(sendUnchecked === true && { sendUnchecked: true }),
  };

  return { server, payload };
}
