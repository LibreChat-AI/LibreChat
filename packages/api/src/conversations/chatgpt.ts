import { randomUUID } from 'node:crypto';
import { Constants, ContentTypes, EModelEndpoint, openAISettings } from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';
import { importDates, normalizeImportedTitle } from './import';
import { orderMessageLineage } from './lineage';

export interface ChatGptThought {
  content?: string | null;
  summary?: string | null;
}

export interface ChatGptExportContent {
  content_type?: string | null;
  thoughts?: ChatGptThought[] | null;
  parts?: readonly unknown[] | null;
  text?: string | null;
  language?: string | null;
}

export interface ChatGptExportMetadata {
  model_slug?: unknown;
  is_visually_hidden_from_conversation?: unknown;
  citations?: readonly (ChatGptCitation | null | undefined)[] | null;
}

export interface ChatGptExportMessage {
  author?: { role?: string | null } | null;
  content?: ChatGptExportContent | null;
  metadata?: ChatGptExportMetadata | null;
  recipient?: string | null;
  create_time?: unknown;
}

export interface ChatGptMappingNode {
  message?: ChatGptExportMessage | null;
  parent?: string | null;
}

export type ChatGptMapping = Readonly<Record<string, ChatGptMappingNode | undefined>>;

export interface ChatGptExportConversation {
  title?: unknown;
  create_time?: unknown;
  update_time?: unknown;
  default_model_slug?: unknown;
  mapping?: ChatGptMapping | null;
}

export interface ChatGptCitationMetadata {
  type?: string;
  title?: string;
  url?: string;
}

export interface ChatGptCitation {
  start_ix?: number;
  end_ix?: number;
  metadata?: ChatGptCitationMetadata | null;
}

type LinkableCitation = ChatGptCitation & {
  start_ix: number;
  end_ix: number;
  metadata: ChatGptCitationMetadata;
};

export interface ChatGptLineage {
  /** Nearest imported ancestor, passing over skipped and hidden nodes. */
  findValidParent: (startId: string | null | undefined) => string;
  /** Reasoning from the thoughts node behind a response, reached through any reasoning recaps. */
  findThinkingContent: (parentId: string | null | undefined) => Agents.ReasoningContentText[];
}

export interface ChatGptBuildOptions {
  requestUserId: string;
  defaultModel?: string;
  endpoint?: string;
  configuredModels?: readonly string[];
  assetNodeIds?: ReadonlySet<string>;
  createId?: () => string;
}

export interface ChatGptBuiltMessage {
  messageId: string;
  parentMessageId: string;
  text: string;
  sender: string;
  isCreatedByUser: boolean;
  isUserSubmitted: true;
  model: string;
  user: string;
  endpoint: string;
  createdAt: Date;
  content?: Array<Agents.ReasoningContentText | { type: 'text'; text: string }>;
}

export interface ChatGptBuiltConversation {
  messageMap: Map<string, string>;
  messages: ChatGptBuiltMessage[];
  endpoint: string;
  title?: string;
  createdAt: Date;
  updatedAt: Date;
  conversationModel?: string;
}

const THOUGHTS = 'thoughts';
const REASONING_RECAP = 'reasoning_recap';
const SKIPPED_CONTENT_TYPES = new Set([
  THOUGHTS,
  REASONING_RECAP,
  'execution_output',
  'user_editable_context',
  'model_editable_context',
  'tether_browsing_display',
  'tether_quote',
  'system_error',
]);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Identifies ChatGPT mapping messages that never rendered as visible user/assistant turns:
 * system/tool roles, visually hidden context blocks (`user_editable_context`), reasoning nodes
 * merged into replies (`thoughts`/`reasoning_recap`), tool calls (`recipient !== 'all'`), and
 * internal execution/browsing outputs.
 */
export function isHiddenChatGptMessage(message?: ChatGptExportMessage | null): boolean {
  if (!message) {
    return true;
  }
  const role = message.author?.role;
  if (role !== 'user' && role !== 'assistant') {
    return true;
  }
  if (message.metadata?.is_visually_hidden_from_conversation === true) {
    return true;
  }
  if (
    role === 'assistant' &&
    typeof message.recipient === 'string' &&
    message.recipient.length > 0 &&
    message.recipient !== 'all'
  ) {
    return true;
  }
  const contentType = message.content?.content_type;
  return !contentType || SKIPPED_CONTENT_TYPES.has(contentType);
}

function extractPartsText(parts: readonly unknown[], trim: boolean): string {
  const pieces: string[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      pieces.push(part);
    } else if (isPlainRecord(part) && typeof part.text === 'string') {
      pieces.push(part.text);
    }
  }
  const joined = pieces.join(' ');
  return trim ? joined.trim() : joined;
}

/**
 * Formats visible text from a ChatGPT export message without dumping non-text multimodal
 * asset pointers or unknown metadata objects as raw JSON.
 */
export function formatChatGptMessageText(message: ChatGptExportMessage): string {
  const content = message.content;
  if (!content) {
    return '';
  }
  const contentType = content.content_type;
  let messageText = '';

  if (contentType === 'text' && Array.isArray(content.parts)) {
    messageText = extractPartsText(content.parts, false);
  } else if (contentType === 'code') {
    if (typeof content.text === 'string' && content.text.length > 0) {
      const language = typeof content.language === 'string' ? content.language : '';
      messageText = `\`\`\`${language}\n${content.text}\n\`\`\``;
    }
  } else if (Array.isArray(content.parts)) {
    messageText = extractPartsText(content.parts, true);
  } else if (typeof content.text === 'string') {
    messageText = content.text;
  }

  if (contentType === 'text' && message.author?.role !== 'user' && messageText) {
    messageText = linkChatGptCitations(messageText, message.metadata?.citations);
  }

  return messageText;
}

function joinThoughts(thoughts: ChatGptThought[] | null | undefined): string {
  if (!Array.isArray(thoughts)) {
    return '';
  }
  return thoughts
    .map((thought) => thought?.content || thought?.summary || '')
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Resolves parent and reasoning ancestry for one exported ChatGPT conversation.
 * Every node's answer is memoized when its walk finishes, so a long run of passed-over
 * ancestors is traversed once for the whole conversation rather than once per descendant.
 * `messageIds` maps export node ids to imported message ids and must not change afterward.
 */
export function createChatGptLineage(
  mapping: ChatGptMapping,
  messageIds: ReadonlyMap<string, string>,
  isSkipped?: (id: string, message: ChatGptExportMessage) => boolean,
): ChatGptLineage {
  const skip =
    isSkipped ?? ((_id: string, message: ChatGptExportMessage) => isHiddenChatGptMessage(message));
  const validParents = new Map<string, string>();
  const thinkingTexts = new Map<string, string>();

  const findValidParent = (startId: string | null | undefined): string => {
    const walked = new Set<string>();
    let resolved: string = Constants.NO_PARENT;
    let nodeId = startId;
    while (nodeId) {
      const known = validParents.get(nodeId);
      if (known !== undefined) {
        resolved = known;
        break;
      }
      const node = mapping[nodeId];
      if (!messageIds.has(nodeId) || walked.has(nodeId) || !node?.message) {
        break;
      }
      walked.add(nodeId);
      if (!skip(nodeId, node.message)) {
        resolved = messageIds.get(nodeId) ?? Constants.NO_PARENT;
        break;
      }
      nodeId = node.parent;
    }
    for (const id of walked) {
      validParents.set(id, resolved);
    }
    return resolved;
  };

  const findThinkingText = (startId: string | null | undefined): string => {
    const path: string[] = [];
    const walked = new Set<string>();
    let baseText = '';
    let nodeId = startId;
    while (nodeId) {
      const known = thinkingTexts.get(nodeId);
      if (known !== undefined) {
        baseText = known;
        break;
      }
      const node = mapping[nodeId];
      if (walked.has(nodeId) || !node?.message) {
        break;
      }
      if (node.message.author?.role === 'user' || !skip(nodeId, node.message)) {
        break;
      }
      walked.add(nodeId);
      path.push(nodeId);
      nodeId = node.parent;
    }
    let acc = baseText;
    for (let i = path.length - 1; i >= 0; i--) {
      const id = path[i];
      const content = mapping[id]?.message?.content;
      if (content?.content_type === THOUGHTS) {
        const own = joinThoughts(content.thoughts);
        if (own) {
          acc = acc ? `${acc}\n\n${own}` : own;
        }
      }
      thinkingTexts.set(id, acc);
    }
    return acc;
  };

  return {
    findValidParent,
    findThinkingContent: (parentId) => {
      const think = findThinkingText(parentId);
      return think ? [{ type: ContentTypes.THINK, think }] : [];
    },
  };
}

function toFiniteEpochDate(value: unknown): Date | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) {
    return undefined;
  }
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

/**
 * Normalizes a single ChatGPT export conversation into visible, lineage-ordered messages
 * ready for persistence under the resolved endpoint and model.
 */
export function buildChatGptConversation(
  conv: ChatGptExportConversation | null | undefined,
  options: ChatGptBuildOptions,
): ChatGptBuiltConversation {
  if (!isPlainRecord(conv) || !isPlainRecord(conv.mapping)) {
    throw new Error('Conversation has no message mapping');
  }

  const endpoint = options.endpoint || EModelEndpoint.openAI;
  const fallbackModel = options.defaultModel || openAISettings.model.default;
  const convModelSlug = nonEmptyString(conv.default_model_slug);
  const createId = options.createId ?? randomUUID;
  const mapping = conv.mapping as ChatGptMapping;
  const entries = Object.entries(mapping);

  const messageMap = new Map<string, string>();
  const skippedIds = new Set<string>();
  const formattedTexts = new Map<string, string>();

  for (const [id, node] of entries) {
    if (!node?.message) {
      continue;
    }
    messageMap.set(id, createId());
    if (isHiddenChatGptMessage(node.message)) {
      skippedIds.add(id);
      continue;
    }
    const text = formatChatGptMessageText(node.message);
    if (text.trim().length === 0 && !options.assetNodeIds?.has(id)) {
      skippedIds.add(id);
      continue;
    }
    formattedTexts.set(id, text);
  }

  const lineage = createChatGptLineage(
    mapping,
    messageMap,
    (id, message) => skippedIds.has(id) || isHiddenChatGptMessage(message),
  );

  const messages: ChatGptBuiltMessage[] = [];
  for (const [id, node] of entries) {
    if (!node?.message || skippedIds.has(id)) {
      continue;
    }
    const newMessageId = messageMap.get(id);
    if (!newMessageId) {
      continue;
    }

    const parentMessageId = lineage.findValidParent(node.parent);
    const messageText = formattedTexts.get(id) ?? '';
    const isCreatedByUser = node.message.author?.role === 'user';
    const msgModelSlug = nonEmptyString(node.message.metadata?.model_slug);
    const model = msgModelSlug || convModelSlug || fallbackModel;

    let sender = isCreatedByUser ? 'user' : 'assistant';
    if (!isCreatedByUser) {
      const gptMatch = model.match(/gpt-(.+)/i);
      sender = gptMatch ? `GPT-${gptMatch[1]}` : model || 'assistant';
    }

    const createdAt =
      toFiniteEpochDate(node.message.create_time) ??
      toFiniteEpochDate(conv.create_time) ??
      new Date();

    const message: ChatGptBuiltMessage = {
      messageId: newMessageId,
      parentMessageId,
      text: messageText,
      sender,
      isCreatedByUser,
      isUserSubmitted: true,
      model,
      user: options.requestUserId,
      endpoint,
      createdAt,
    };

    if (!isCreatedByUser) {
      const thinkingContent = lineage.findThinkingContent(node.parent);
      if (thinkingContent.length > 0) {
        message.content = [...thinkingContent, { type: 'text', text: messageText }];
      }
    }

    messages.push(message);
  }

  const title = normalizeImportedTitle(conv.title);
  if (messages.length === 0) {
    const now = new Date();
    return {
      messageMap: new Map(),
      messages,
      endpoint,
      title,
      createdAt: now,
      updatedAt: now,
    };
  }

  const { createdAt, updatedAt } = importDates(messages, {
    create_time: typeof conv.create_time === 'number' ? conv.create_time : undefined,
    update_time: typeof conv.update_time === 'number' ? conv.update_time : undefined,
  });
  orderMessageLineage(messages);

  const conversationModel =
    convModelSlug &&
    (options.configuredModels?.length
      ? options.configuredModels.includes(convModelSlug)
      : endpoint === EModelEndpoint.openAI)
      ? convModelSlug
      : undefined;

  return {
    messageMap,
    messages,
    endpoint,
    title,
    createdAt,
    updatedAt,
    conversationModel,
  };
}

/**
 * Drops messages that remain empty after attachment resolution (for example when an
 * asset-only node's file was rejected by size/MIME policy) and re-parents their children.
 */
export function pruneEmptyMessages<
  T extends {
    messageId?: unknown;
    parentMessageId?: unknown;
    text?: unknown;
    files?: unknown;
    content?: unknown;
  },
>(messages: T[]): T[] {
  const keep = new Set<string>();
  const parents = new Map<string, string>();
  for (const message of messages) {
    const id = typeof message.messageId === 'string' ? message.messageId : '';
    const parent =
      typeof message.parentMessageId === 'string' ? message.parentMessageId : Constants.NO_PARENT;
    if (id) {
      parents.set(id, parent);
    }
    const hasText = typeof message.text === 'string' && message.text.trim().length > 0;
    const hasFiles = Array.isArray(message.files) && message.files.length > 0;
    const hasContent = Array.isArray(message.content) && message.content.length > 0;
    if (id && (hasText || hasFiles || hasContent)) {
      keep.add(id);
    }
  }
  if (keep.size === messages.length) {
    return messages;
  }
  const kept: T[] = [];
  for (const message of messages) {
    const id = typeof message.messageId === 'string' ? message.messageId : '';
    if (!id || !keep.has(id)) {
      continue;
    }
    const visited = new Set<string>([id]);
    let parent = parents.get(id) ?? Constants.NO_PARENT;
    while (parent && parent !== Constants.NO_PARENT && !keep.has(parent) && !visited.has(parent)) {
      visited.add(parent);
      parent = parents.get(parent) ?? Constants.NO_PARENT;
    }
    message.parentMessageId = keep.has(parent) ? parent : Constants.NO_PARENT;
    kept.push(message);
  }
  return kept;
}

const isIndex = (value: number | undefined): value is number => Number.isInteger(value);

function isLinkableCitation(
  citation: ChatGptCitation | null | undefined,
): citation is LinkableCitation {
  if (citation?.metadata?.type !== 'webpage') {
    return false;
  }
  const { start_ix: start, end_ix: end } = citation;
  return isIndex(start) && isIndex(end) && start >= 0 && start < end;
}

/**
 * Replaces webpage citation markers with Markdown links in a single pass over the text.
 * Citations apply from the end of the text backward, with indices past the end clamped to it
 * as `String.prototype.slice` would; a citation overlapping one already applied is left out.
 */
export function linkChatGptCitations(
  text: string,
  citations: readonly (ChatGptCitation | null | undefined)[] | null | undefined,
): string {
  if (!text || !Array.isArray(citations)) {
    return text;
  }

  const linkable = citations.filter(isLinkableCitation).sort((a, b) => b.start_ix - a.start_ix);
  const pieces: string[] = [];
  let boundary = text.length;
  for (const citation of linkable) {
    const end = Math.min(citation.end_ix, text.length);
    if (end > boundary) {
      continue;
    }
    pieces.push(
      text.slice(end, boundary),
      ` ([${citation.metadata.title}](${citation.metadata.url}))`,
    );
    boundary = Math.min(citation.start_ix, text.length);
  }

  if (pieces.length === 0) {
    return text;
  }
  pieces.push(text.slice(0, boundary));
  return pieces.reverse().join('');
}
