import { ContentTypes, EModelEndpoint } from 'librechat-data-provider';
import type {
  ResponseTurnWrites,
  StoredResponseRecord,
  ResponseTerminalReceipt,
} from '@librechat/data-schemas';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { ResponseTurnIntent } from './foreground';
import type { InternalMessage } from './service';
import type { Response } from './types';
import { readResponseProjectionState } from './projectionState';
import { projectStoredResponseMessage } from './foreground';
import { projectResponseInputContent } from './persistence';
import { readBackgroundFileRequest } from './fileRequest';
import { convertInputToMessages } from './service';
import { storedFinishReason } from './segments';
import { submittedFiles } from './replayItem';

function isServerNameMap(value: unknown): value is Record<string, string> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

/** Rebuild canonical writes from immutable request/receipt bytes, without a live request closure. */
export async function projectCanonicalResponseTurn(
  record: StoredResponseRecord,
  receipt: ResponseTerminalReceipt,
  getOwnerText?: OwnerTextFactory,
): Promise<ResponseTurnWrites | undefined> {
  if (!receipt.turnJSON) return undefined; // Failures before turn preparation have no history to materialize.
  const intent = JSON.parse(receipt.turnJSON) as ResponseTurnIntent;
  if (
    (intent.version !== 1 && intent.version !== 2 && intent.version !== 3) ||
    intent.context.userId !== record.userId ||
    intent.conversation.conversationId !== record.conversationId ||
    intent.conversation.agent_id !== record.agentId ||
    !Array.isArray(intent.inputs) ||
    typeof intent.parentMessageId !== 'string' ||
    (intent.mcpServerNames !== undefined && !isServerNameMap(intent.mcpServerNames)) ||
    (intent.skillCards !== undefined && !Array.isArray(intent.skillCards)) ||
    (intent.attachments !== undefined && !Array.isArray(intent.attachments))
  )
    throw new Error('Response turn projection identity changed');
  const request = await readBackgroundFileRequest(record, getOwnerText);
  const inputs = convertInputToMessages(request.input, intent.version === 1 ? 1 : 2);
  // A pause has stored them, so a run that is resumed or stopped after it brings none.
  const stored = record.resume != null || record.review != null;
  if (
    intent.inputs.length === 0
      ? inputs.length !== 0 && !stored
      : record.resume != null || inputs.length !== intent.inputs.length
  )
    throw new Error('Response input projection changed');
  const response = JSON.parse(receipt.responseJSON) as Response;
  const privateReasoning = readResponseProjectionState(response, intent.projectionState);
  const projectedInputs = intent.inputs.map((layout, index) => {
    if (
      layout.index !== index ||
      !layout.messageId ||
      !layout.parentMessageId ||
      (index > 0 && layout.parentMessageId !== intent.inputs[index - 1].messageId) ||
      (layout.mcpServerNames !== undefined && !isServerNameMap(layout.mcpServerNames)) ||
      (layout.contextUpdates !== undefined && !Array.isArray(layout.contextUpdates))
    )
      throw new Error('Response input ancestry changed');
    const message: InternalMessage = inputs[index];
    const origin = layout.clientToolOrigin;
    if (
      origin &&
      (origin.responseId !== record.parentMessageId ||
        origin.responseId !== layout.parentMessageId ||
        !Array.isArray(origin.callIds))
    )
      throw new Error('Response tool ancestry changed');
    return {
      messageId: layout.messageId,
      ...(layout.sentAt && { createdAt: new Date(layout.sentAt) }),
      ...(layout.contextUpdates && { contextUpdates: layout.contextUpdates }),
      ...(intent.version === 3 &&
        layout.responseFileReplay && { responseFileReplay: layout.responseFileReplay }),
      ...(message[submittedFiles] && { namedFiles: message[submittedFiles] }),
      parentMessageId: layout.parentMessageId,
      conversationId: record.conversationId,
      isCreatedByUser: message.role === 'user',
      isUserSubmitted: true,
      metadata: {
        responseInputRole: message.role,
        ...(intent.version === 3 && layout.responseFileReplay && { responseHasFileReplay: true }),
        ...(origin && { responseClientToolOrigin: origin }),
      },
      text: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
      content:
        typeof message.content === 'string'
          ? [{ type: ContentTypes.TEXT, text: message.content }]
          : projectResponseInputContent(message.content, origin, layout.mcpServerNames),
      sender: { user: 'User', system: 'System', assistant: 'Agent' }[message.role],
      endpoint: EModelEndpoint.agents,
      model: record.agentId,
    };
  });
  if (
    intent.inputs.length &&
    intent.inputs[intent.inputs.length - 1]?.messageId !== intent.parentMessageId
  )
    throw new Error('Response output ancestry changed');
  return {
    intentJSON: receipt.turnJSON,
    context: {
      ...intent.context,
      expiredAt: intent.context.expiredAt ? new Date(intent.context.expiredAt) : undefined,
    },
    conversation: intent.conversation,
    initialAgentId: intent.initialAgentId,
    ...(intent.conversationCreatedAt && {
      createdAtOnInsert: new Date(intent.conversationCreatedAt),
    }),
    messages: [
      ...projectedInputs,
      {
        messageId: record.responseId,
        conversationId: record.conversationId,
        ...projectStoredResponseMessage(
          response,
          intent.parentMessageId,
          intent.mcpServerNames,
          privateReasoning,
          record.sourceKeyId,
          intent.skillCards,
        ),
        ...intent.trace,
        ...(intent.providerBlock && { providerBlock: intent.providerBlock }),
        isCreatedByUser: false,
        sender: 'Agent',
        endpoint: EModelEndpoint.agents,
        model: record.agentId,
        finish_reason: storedFinishReason(response),
        tokenCount: intent.visibleOutputTokens ?? response.usage?.output_tokens,
        ...(intent.attachments && { attachments: intent.attachments }),
      },
    ],
  };
}
