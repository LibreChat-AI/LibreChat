import { Constants, decideDestinationWrite, parseTextParts } from 'librechat-data-provider';
import {
  CLIENT_MESSAGE_SELECT,
  MEILI_SEARCH_LIMIT,
  buildRetentionVisibilityFilter,
} from '@librechat/data-schemas';
import type { IConversation, IMessage, MessageMethods } from '@librechat/data-schemas';
import type { TMessageContentParts } from 'librechat-data-provider';
import { stripPrivateMessageFields } from '../protection/private/view';

type Candidate = { messageId: string; conversationId: string };

type SearchDeps = Pick<MessageMethods, 'searchMessages' | 'getMessages'> & {
  getConvosQueried(
    user: string,
    hits: Candidate[],
    cursor: string | null,
    limit: number,
  ): Promise<{ conversations: Pick<IConversation, 'conversationId' | 'title' | 'model'>[] }>;
};

type SearchMessage = Candidate & {
  text?: string;
  content?: unknown[];
  title?: string;
  model?: string;
};

function allowsLegacyHit(row: Pick<IMessage, 'privacyRevision' | 'finish_reason'>): boolean {
  const prefix =
    row.finish_reason === Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON ||
    row.finish_reason === Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON;
  if (!prefix && row.privacyRevision == null) return true;
  // An old index hit is not evidence that this protected row may be discovered through search.
  return decideDestinationWrite({
    destination: 'search_index',
    scope: 'owner',
    source: prefix ? 'assistant_reply' : 'user_message',
    payload: prefix ? 'approved_prefix' : 'canonical_text',
    binding: { tenantId: '', scopeId: '', writeId: '' },
  }).ok;
}

export async function searchCurrentMessages(
  deps: SearchDeps,
  {
    user,
    search,
    cursor,
    limit,
  }: { user: string; search: string; cursor: string | null; limit: number },
): Promise<{ messages: SearchMessage[]; nextCursor: null }> {
  const { hits = [] } = await deps.searchMessages(search, {
    filter: `user = "${user}"`,
    limit: Math.min(limit, MEILI_SEARCH_LIMIT),
    attributesToRetrieve: ['messageId', 'conversationId'],
  });
  const candidates = hits.filter(
    (hit): hit is Candidate =>
      typeof hit.messageId === 'string' && typeof hit.conversationId === 'string',
  );
  const { conversations } = await deps.getConvosQueried(user, candidates, cursor, limit);
  const convos = new Map(conversations.map((convo) => [convo.conversationId, convo]));
  const ids = candidates
    .filter((hit) => convos.has(hit.conversationId))
    .map((hit) => hit.messageId);
  if (ids.length === 0) {
    return { messages: [], nextCursor: null };
  }

  const rows = await deps.getMessages(
    {
      user,
      messageId: { $in: ids },
      ...buildRetentionVisibilityFilter<IMessage>(),
      subagentTask: { $exists: false },
    },
    CLIENT_MESSAGE_SELECT,
  );
  const byId = new Map(rows.map((row) => [row.messageId, row]));
  const messages: SearchMessage[] = [];
  for (const hit of candidates) {
    const convo = convos.get(hit.conversationId);
    const row = byId.get(hit.messageId);
    if (!convo || row?.conversationId !== hit.conversationId || !allowsLegacyHit(row)) {
      continue;
    }
    /** Search does not expose the history-only trigger record. */
    const { trigger: _trigger, ...selected } = row;
    const message = stripPrivateMessageFields(selected);
    messages.push({
      ...message,
      text:
        Array.isArray(row.content) && row.content.length > 0
          ? parseTextParts(row.content as TMessageContentParts[], false, { includeSteer: true })
          : row.text,
      title: convo.title,
      model: convo.model,
    });
  }
  return { messages, nextCursor: null };
}
