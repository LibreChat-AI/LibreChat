import { isRetiredEndpoint } from 'librechat-data-provider';
import type { TConversation, CodeWorkspaceSelection } from 'librechat-data-provider';

export function getRetiredConversationRefusal(
  conversation?: { endpoint?: string | null; endpointType?: string | null } | null,
): { code: 'CONVERSATION_ENDPOINT_RETIRED'; error: string } | null {
  if (
    !isRetiredEndpoint(conversation?.endpoint) &&
    !isRetiredEndpoint(conversation?.endpointType)
  ) {
    return null;
  }
  return {
    code: 'CONVERSATION_ENDPOINT_RETIRED',
    error: 'This conversation is read-only. Start a new chat to continue.',
  };
}

/** Never turn another conversation's stored workspace into an explicit run selection. */
export function resolveRunCodeWorkspaces({
  conversationId,
  requestedSelections,
  conversation,
}: {
  conversationId: string;
  requestedSelections?: CodeWorkspaceSelection[] | null;
  conversation?: Pick<TConversation, 'conversationId' | 'codeWorkspaces'> | null;
}): CodeWorkspaceSelection[] | undefined {
  return (
    requestedSelections ??
    (conversation?.conversationId === conversationId ? conversation.codeWorkspaces : undefined)
  );
}

/** Reuse resolved state only for the conversation the run will actually execute. */
export async function resolveRunConversation<TConversation>({
  request,
  conversationId,
  loadConversation,
}: {
  request: {
    body?: { conversationId?: string };
    resolvedConversation?: TConversation | null;
    resolvedRunConversation?: { id: string; conversation: TConversation | null };
  };
  conversationId?: string;
  loadConversation: (conversationId: string) => Promise<TConversation | null | undefined>;
}): Promise<TConversation | null | undefined> {
  if (
    conversationId === request.body?.conversationId &&
    Object.prototype.hasOwnProperty.call(request, 'resolvedConversation')
  ) {
    return request.resolvedConversation;
  }
  const target = request.resolvedRunConversation;
  if (target && target.id === conversationId) {
    return target.conversation;
  }
  if (typeof conversationId !== 'string' || conversationId === '') {
    return null;
  }
  return loadConversation(conversationId);
}

export interface ConversationAnchorSource {
  createdAt?: Date | string | number | null;
}

export interface ConversationAnchor<TConversation extends ConversationAnchorSource> {
  createdAt: string;
  conversation: TConversation | null | undefined;
}

/** Capture the turn revision before generation, including conversations resolved after job creation. */
export async function attachConversationCreatedAt<
  T extends ConversationAnchorSource & { messageHistoryRevision?: string },
>(
  req: {
    body: { conversationId?: string };
    conversationCreatedAt?: string;
    resolvedConversation?: T | null;
    observedHistory?: { revision?: string };
  },
  conversationId: string,
  anchor: Promise<ConversationAnchor<T>>,
  initial: string | undefined,
  persistRevision: (revision: string) => Promise<unknown>,
): Promise<void> {
  req.body.conversationId = conversationId;
  const resolved = await anchor;
  req.conversationCreatedAt = resolved.createdAt;
  if (resolved.conversation !== undefined) req.resolvedConversation = resolved.conversation;
  const revision = req.resolvedConversation?.messageHistoryRevision;
  req.observedHistory = { revision };
  if (revision && revision !== initial) await persistRevision(revision);
}

interface ResolveConversationAnchorOptions<TConversation extends ConversationAnchorSource> {
  isNewConversation: boolean;
  loadConversation: () => Promise<TConversation | null | undefined>;
  now?: () => Date;
  onLoadError?: (error: Error) => void;
}

export function toValidISOString(
  value: Date | string | number | null | undefined,
): string | undefined {
  if (value == null) {
    return;
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export async function resolveConversationAnchor<TConversation extends ConversationAnchorSource>({
  isNewConversation,
  loadConversation,
  now = () => new Date(),
  onLoadError,
}: ResolveConversationAnchorOptions<TConversation>): Promise<ConversationAnchor<TConversation>> {
  if (isNewConversation) {
    return {
      createdAt: now().toISOString(),
      conversation: undefined,
    };
  }

  try {
    const conversation = await loadConversation();
    return {
      createdAt: toValidISOString(conversation?.createdAt) ?? now().toISOString(),
      conversation,
    };
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    onLoadError?.(normalizedError);
    return {
      createdAt: now().toISOString(),
      conversation: undefined,
    };
  }
}
