import {
  Constants,
  ContentTypes,
  ImageEditErrorCode,
  resolveDisplayToolCall,
} from 'librechat-data-provider';
import type {
  TAttachment,
  TFile,
  TImageEdit,
  TImageEditShape,
  TMessage,
  TSubmission,
} from 'librechat-data-provider';
import { extractText } from '../parts/output';
import { classifyErrorText } from '../errors';

/** The picture an area edit produced, with what the tool was asked for. */
export type AreaResult = {
  fileId: string;
  path: string;
  /** The reply message that holds the newly created picture. */
  messageId?: string;
  filename?: string;
  args?: Record<string, unknown>;
};

/** Where the turn that asked for an area edit stands. */
export type AreaTurn =
  | { status: 'working' }
  | { status: 'done'; result: AreaResult }
  /** Ended by a person before any picture was made, which is not a failure. */
  | { status: 'stopped' }
  | { status: 'failed'; code?: string };

/**
 * What a failed edit leaves to do: try the same again, send another area (the server could not
 * read this one), or nothing, because the same picture and agent will be refused again.
 */
export function areaNextStep(code?: string): 'retry' | 'redraw' | 'none' {
  switch (code) {
    case ImageEditErrorCode.sourceNotFound:
    case ImageEditErrorCode.unsupportedImage:
    case ImageEditErrorCode.imageTooLarge:
    case ImageEditErrorCode.notSupported:
      return 'none';
    case ImageEditErrorCode.invalid:
      return 'redraw';
    default:
      return 'retry';
  }
}

type ImageFile = TAttachment & Partial<TFile> & { toolCallId?: string };

function parseArgs(args: unknown): Record<string, unknown> | undefined {
  if (typeof args !== 'string') {
    return args as Record<string, unknown> | undefined;
  }
  try {
    return JSON.parse(args) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The arguments of the reply's tool call that made a file, when they can be read. */
function argsOf(reply: TMessage, toolCallId?: string): Record<string, unknown> | undefined {
  for (const part of reply.content ?? []) {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call = part[ContentTypes.TOOL_CALL] as { id?: string; args?: unknown } | undefined;
    if (!call || call.id !== toolCallId) {
      continue;
    }
    return parseArgs(resolveDisplayToolCall(call).args);
  }
  return undefined;
}

/** The newest picture of a reply that its tool call made from `source`, not from another one. */
function imageOf(
  attachments: TAttachment[] | undefined,
  source: string,
  reply: TMessage,
): AreaResult | null {
  for (let i = (attachments?.length ?? 0) - 1; i >= 0; i--) {
    const file = attachments?.[i] as ImageFile | undefined;
    if (!file?.file_id || file.file_id === source || !file.filepath || !file.width) {
      continue;
    }
    const args = argsOf(reply, file.toolCallId);
    if (Array.isArray(args?.image_ids) && args.image_ids.includes(source)) {
      return {
        fileId: file.file_id,
        path: file.filepath,
        messageId: reply.messageId,
        filename: file.filename,
        args,
      };
    }
  }
  return null;
}

const imageTools = new Set([
  'image_edit_oai',
  'image_gen_oai',
  'gemini_image_gen',
  'flux',
  'stable-diffusion',
]);

// Tool failures can be followed by a normal assistant message. Only trust the
// approved refusal from an image tool, never a code quoted in the reply text.
function toolErrorCode(reply: TMessage, source: string): ImageEditErrorCode | undefined {
  const parts = reply.content ?? [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part?.type !== ContentTypes.TOOL_CALL || !part.tool_call) {
      continue;
    }
    const stored = 'function' in part.tool_call ? part.tool_call.function : part.tool_call;
    if (!('name' in stored)) {
      continue;
    }
    const call = resolveDisplayToolCall(stored);
    if (!imageTools.has(call.name)) {
      continue;
    }
    const { rawError, text } = extractText(typeof call.output === 'string' ? call.output : '');
    const output = rawError || text;
    const match = /^Error: The [^(]+\((image_edit_[a-z_]+)\)\./.exec(output);
    // A restored turn can be refused before the tool arguments are checked.
    const restored = output.startsWith('Error: The selected image area cannot be applied (');
    if (!restored) {
      if (call.name !== 'image_edit_oai') {
        continue;
      }
      const args = 'arguments' in call ? call.arguments : call.args;
      const ids = parseArgs(args)?.image_ids;
      if (Array.isArray(ids) && !ids.includes(source)) {
        continue;
      }
      if (!Array.isArray(ids) && !match) {
        continue;
      }
    }
    return match ? Object.values(ImageEditErrorCode).find((code) => code === match[1]) : undefined;
  }
  return undefined;
}

/** The code of the error a reply carries, if it carries one. */
function errorCode(reply: TMessage): string | undefined {
  const part = reply.content?.find((item) => item?.type === ContentTypes.ERROR);
  const text =
    part?.type === ContentTypes.ERROR
      ? String(part[ContentTypes.ERROR] ?? part.text ?? '')
      : reply.text;
  if (!text || (!reply.error && part == null)) {
    return undefined;
  }
  const kind = classifyErrorText(text);
  return kind.kind === 'payload' ? kind.code : undefined;
}

/** How the next try of a failed edit is sent. */
export type AreaAttempt =
  /** Nothing changed: the same message is answered again, beside the reply that failed. */
  | { kind: 'again'; prompt: TMessage; target: TMessage }
  /** The text or the area changed: a new version of the message, as editing one makes. */
  | { kind: 'edit'; prompt: TMessage };

const outline = (shape: TImageEditShape) =>
  shape.type === 'brush'
    ? [shape.type, shape.size, shape.points]
    : [shape.type, shape.x, shape.y, shape.width, shape.height];

const sameArea = (a: TImageEdit, b: TImageEdit) =>
  a.file_id === b.file_id &&
  JSON.stringify(a.shapes.map(outline)) === JSON.stringify(b.shapes.map(outline));

/** What another try of the message `failed` does; `null` when the chat holds no such message. */
export function nextAreaAttempt(
  messages: TMessage[] | undefined,
  failed: string,
  edit: TImageEdit,
  text: string,
): AreaAttempt | null {
  let prompt: TMessage | undefined;
  let reply: TMessage | undefined;
  for (const message of messages ?? []) {
    if (message.messageId === failed) {
      prompt = message;
    } else if (message.parentMessageId === failed) {
      reply = message;
    }
  }
  if (!prompt) {
    return null;
  }
  const unchanged = prompt.text === text && prompt.imageEdit && sameArea(prompt.imageEdit, edit);
  return unchanged ? { kind: 'again', prompt, target: reply ?? prompt } : { kind: 'edit', prompt };
}

function resolveActiveBranch(
  messages: TMessage[] | undefined,
  latestId?: string,
): { byId: Map<string, TMessage>; branch: Set<string> } | null {
  const list = messages ?? [];
  if (latestId == null || list.length === 0) {
    return null;
  }
  const byId = new Map<string, TMessage>();
  for (const message of list) {
    byId.set(message.messageId, message);
  }
  if (!byId.has(latestId)) {
    return null;
  }
  const branch = new Set<string>();
  let id: string | null | undefined = latestId;
  while (id != null && !branch.has(id)) {
    branch.add(id);
    id = byId.get(id)?.parentMessageId;
  }
  return { byId, branch };
}

/**
 * The user message id owned by a live area-edit submission, or `null` for ordinary messages,
 * non-area regenerations, edits, or submissions belonging to another conversation.
 */
export function liveAreaSentId(
  submission: TSubmission | null | undefined,
  conversationId?: string | null,
): string | null {
  if (!submission?.userMessage?.imageEdit) {
    return null;
  }
  const subConvo = submission.conversation?.conversationId;
  if (
    conversationId &&
    subConvo &&
    conversationId !== Constants.NEW_CONVO &&
    subConvo !== Constants.NEW_CONVO &&
    subConvo !== conversationId
  ) {
    return null;
  }
  if (submission.isRegenerate) {
    return (
      submission.initialResponse?.parentMessageId ??
      submission.userMessage.overrideParentMessageId ??
      null
    );
  }
  return submission.userMessage.messageId ?? null;
}

/**
 * Reads the turn a sent message started from the messages of its chat. Counts as working only
 * when `liveSentId` (the live area turn's own user message id) matches `sentId` on the active
 * branch; nothing is derived from a pane-wide submitting flag.
 */
export function readAreaTurn({
  messages,
  sentId,
  source,
  liveSentId,
  latestId,
  live,
}: {
  messages: TMessage[] | undefined;
  sentId: string;
  /** The picture the message asked to change. */
  source: string;
  /** The live area turn's own user message id, or `null` when none is running. */
  liveSentId?: string | null;
  latestId?: string;
  /** Attachments streamed for a reply that the cached message does not hold yet. */
  live?: Record<string, TAttachment[] | undefined>;
}): AreaTurn | null {
  const list = messages ?? [];
  const active = resolveActiveBranch(list, latestId);

  let prompt: TMessage | undefined;
  let reply: TMessage | undefined;
  for (const message of list) {
    if (active != null && !active.branch.has(message.messageId)) {
      continue;
    }
    if (message.messageId === sentId) {
      prompt = message;
    } else if (message.parentMessageId === sentId) {
      reply = message;
    }
  }
  const isLive = liveSentId != null && liveSentId === sentId;
  const onBranch =
    active == null
      ? list.length === 0 || prompt != null || reply != null
      : active.branch.has(sentId);
  if (!onBranch) {
    return null;
  }
  if (!reply) {
    if (isLive) {
      return { status: 'working' };
    }
    return prompt ? { status: 'failed' } : null;
  }
  const result =
    imageOf(reply.attachments, source, reply) ?? imageOf(live?.[reply.messageId], source, reply);
  if (result) {
    return { status: 'done', result };
  }
  if (isLive && !reply.error && (latestId == null || latestId === reply.messageId)) {
    return { status: 'working' };
  }
  const code = errorCode(reply);
  const stopped = reply.unfinished === true || reply.finish_reason === 'incomplete';
  return stopped && code == null && !reply.error
    ? { status: 'stopped' }
    : { status: 'failed', code: code ?? toolErrorCode(reply, source) };
}
