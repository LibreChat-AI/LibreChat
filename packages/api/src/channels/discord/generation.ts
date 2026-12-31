import { z } from 'zod';
import { getTenantId } from '@librechat/data-schemas';
import { APPROVAL_EXPIRED_ERROR, ContentTypes } from 'librechat-data-provider';
import type { AgentTriggerExecutionResult } from '~/agents/triggers/host';
import type { AdmittedInteraction } from './commands';
import { DISCORD_ASK_EVENT, DISCORD_EVENT_SOURCE } from '~/agents/chat/origin';
import { createAgentTriggerEnvelope } from '~/agents/triggers/envelope';
import { discordAskAnswer, discordAskTurn } from './ask';
import { ownsGeneration } from '~/stream/metadata';
import copy from './locales/en.json';

interface Receipt {
  conversationId: string;
  streamId?: string;
  responseMessageId?: string;
  generationCreatedAt?: number;
  inputShown?: true;
  replaced?: true;
  settled?: true;
  agentId: string;
}
export const discordAskReceipt: z.ZodType<Receipt> = z.object({
  conversationId: z.uuid(),
  streamId: z.string().optional(),
  responseMessageId: z.string().optional(),
  generationCreatedAt: z.number().int().optional(),
  inputShown: z.literal(true).optional(),
  replaced: z.literal(true).optional(),
  settled: z.literal(true).optional(),
  agentId: z.string(),
});
type Job = {
  status: string;
  createdAt: number;
  metadata: { userId: string; tenantId?: string; responseMessageId?: string };
};
type Message = {
  conversationId: string;
  isCreatedByUser: boolean;
  isUserSubmitted?: boolean;
  userSubmittedPaths?: string[];
  unfinished?: boolean;
  metadata?: Record<string, unknown>;
  text?: string;
  content?: unknown[];
  files?: unknown[];
  attachments?: unknown[];
  error?: boolean;
};
const expired = z.object({
  type: z.literal(ContentTypes.ERROR),
  error: z.literal(APPROVAL_EXPIRED_ERROR),
});
const partSchema = z.object({
  type: z.string(),
  text: z.union([z.string(), z.object({ value: z.string() })]).optional(),
});
const fileSchema = z.object({ filepath: z.string().optional(), url: z.string().optional() });
/** Generated files persist as attachments with a file id; search and UI resources carry none. */
const generatedSchema = fileSchema.extend({
  file_id: z.string().min(1),
  viewed: z.boolean().optional(),
});
function output(message: Message) {
  const paths = new Set<string>();
  const file = (value: unknown) => {
    if (typeof value === 'string') paths.add(value);
    else {
      const parsed = fileSchema.safeParse(value);
      if (parsed.success) {
        if (parsed.data.filepath) paths.add(parsed.data.filepath);
        if (parsed.data.url) paths.add(parsed.data.url);
      }
    }
  };
  let artifact = Boolean(message.files?.length);
  for (const value of message.files ?? []) file(value);
  for (const value of message.attachments ?? []) {
    const generated = generatedSchema.safeParse(value);
    /** A picture that the agent looked at is no result of the answer. */
    if (!generated.success || generated.data.viewed) continue;
    artifact = true;
    file(value);
  }
  const parts: string[] = [];
  for (const item of message.content ?? []) {
    const part = partSchema.safeParse(item);
    if (!part.success) continue;
    const { type, text } = part.data;
    if (['image_file', 'image_url', 'video_url', 'input_audio'].includes(type)) {
      artifact = true;
      file(z.record(z.string(), z.unknown()).parse(item)[type]);
    }
    if (type === 'tool_call') parts.length = 0;
    if (type === 'text' && text) parts.push(typeof text === 'string' ? text : text.value);
  }
  let text = message.content?.length ? parts.join('\n') : (message.text ?? '');
  for (const path of paths) if (path) text = text.replaceAll(path, '');
  text = text.replace(
    /(?:sandbox:|attachment:|data:)[^\s)<>]+|(?:https?:\/\/[^\s)<>]+|\/(?:api\/files|files|images)\/[^\s)<>]+)/giu,
    (value) => {
      if (
        /^(?:sandbox:|attachment:|data:|\/(?:api\/files|files|images)\/)|[?&](?:X-Amz-(?:Signature|Credential|Security-Token)|X-Goog-(?:Signature|Credential)|Signature|sig|token|Policy|Key-Pair-Id)=|\/(?:api\/files|files\/download)\//iu.test(
          value,
        )
      ) {
        artifact = true;
        return '';
      }
      return value;
    },
  );
  return { text: text.trim(), artifact };
}
/** The reply a finished response message gives, or undefined while it says nothing yet. */
function reply(
  message: Message,
  conversationId: string,
  link: URL,
  attachmentLimit?: number,
): ReturnType<typeof discordAskAnswer> | undefined {
  const assistant = message.conversationId === conversationId && !message.isCreatedByUser;
  if (
    assistant &&
    message.unfinished &&
    (message.metadata?.stopped === true ||
      expired.safeParse(message.content?.[message.content.length - 1]).success)
  )
    return { content: copy.stoppedAnswer };
  if (message.isUserSubmitted || message.userSubmittedPaths?.length)
    return { content: copy.emptyAnswer };
  if (assistant && !message.unfinished && !message.error) {
    const { text, artifact } = output(message);
    if (artifact || text)
      return discordAskAnswer(text, link, artifact ? 'artifact' : false, attachmentLimit);
  }
  if (message.error) return { content: copy.stoppedAnswer };
}
export function createDiscordAskGeneration(deps: {
  dispatch: (
    envelope: ReturnType<typeof createAgentTriggerEnvelope>,
    options?: { signal?: AbortSignal },
  ) => Promise<AgentTriggerExecutionResult>;
  resume: (
    streamId: string,
    generationCreatedAt: number,
  ) => Promise<{ pendingOAuthPrompts?: readonly unknown[] } | null>;
  job: (id: string) => Promise<Job | undefined>;
  message: (params: { user: string; messageId: string }) => Promise<Message | null>;
  /** The first response of a conversation, for a turn that finished before its receipt. */
  messages?: (
    filter: { user: string; conversationId: string; isCreatedByUser: false },
    select: undefined,
    options: { sort: { createdAt: 1 }; limit: 1 },
  ) => Promise<Message[]>;
  stop: (streamId: string, options: { expectedCreatedAt: number }) => Promise<unknown>;
}) {
  async function current(receipt: Receipt, owner: string): Promise<Job | undefined> {
    if (!receipt.streamId || receipt.generationCreatedAt === undefined) return;
    const job = await deps.job(receipt.streamId);
    const createdAt = receipt.generationCreatedAt;
    if (job && ownsGeneration(job, { userId: owner, tenantId: getTenantId(), createdAt }))
      return job;
  }
  return {
    async start(
      event: AdmittedInteraction,
      agentId: string,
      key: Buffer,
      signal?: AbortSignal,
    ): Promise<Receipt> {
      if (!event.sender || !event.ask) throw new Error('Missing authorized Discord turn');
      const turn = discordAskTurn(key, event, event.ask.prompt);
      const id = turn.clientRequestId;
      // UUIDv8 derived from the opaque delivery id makes retries converge on one fresh conversation.
      const conversationId = [
        id.slice(0, 8),
        id.slice(8, 12),
        '8' + id.slice(13, 16),
        'a' + id.slice(17, 20),
        id.slice(20, 32),
      ].join('-');
      const at = Number(BigInt(event.eventId) >> BigInt(22)) + 1420070400000;
      const principal = { id: event.sender.userId, tenantId: getTenantId() };
      const result = await deps.dispatch(
        createAgentTriggerEnvelope({
          mode: 'fire',
          requestId: id,
          deliveryId: id,
          receivedAt: at,
          principal,
          event: {
            id,
            type: DISCORD_ASK_EVENT,
            occurredAt: at,
            source: { type: DISCORD_EVENT_SOURCE, id },
          },
          input: turn.text,
          target: { agentId },
          run: { conversationId },
        }),
        { signal },
      );
      if (result.mode !== 'fire' || result.conversationId !== conversationId)
        throw new Error('Unexpected Discord generation identity');
      if (result.status === 'replaced' || result.status === 'settled')
        return discordAskReceipt.parse({
          conversationId,
          agentId,
          ...(result.status === 'replaced' ? { replaced: true } : { settled: true }),
        });
      return discordAskReceipt.parse({
        conversationId: result.conversationId,
        streamId: result.streamId,
        responseMessageId: result.responseMessageId,
        generationCreatedAt: result.generationCreatedAt,
        agentId,
      });
    },
    async stop(receipt: Receipt, owner: string): Promise<void> {
      const job = await current(receipt, owner);
      if (job && receipt.streamId && ['running', 'requires_action'].includes(job.status))
        await deps.stop(receipt.streamId, { expectedCreatedAt: job.createdAt });
    },
    async answer(
      receipt: Receipt,
      owner: string,
      webBase: string,
      cutoff: boolean,
      attachmentLimit?: number,
    ): Promise<
      | ReturnType<typeof discordAskAnswer>
      | { input: ReturnType<typeof discordAskAnswer>; responseMessageId?: string }
      | null
    > {
      const link = new URL(webBase);
      link.pathname = link.pathname.replace(/\/$/, '') + '/c/' + receipt.conversationId;
      if (receipt.settled) {
        // A retried dispatch finds the turn already done: answer from its stored response. The
        // turn opened this conversation, so its answer is the first one; the owner may have
        // continued the conversation on the web since.
        const [message] =
          (await deps.messages?.(
            { user: owner, conversationId: receipt.conversationId, isCreatedByUser: false },
            undefined,
            { sort: { createdAt: 1 }, limit: 1 },
          )) ?? [];
        return (
          (message && reply(message, receipt.conversationId, link, attachmentLimit)) ??
          discordAskAnswer('', link, true)
        );
      }
      if (receipt.replaced) return discordAskAnswer('', link, true);
      const job = await current(receipt, owner);
      if (job?.status === 'error' || job?.status === 'aborted')
        return { content: copy.stoppedAnswer };
      if (job?.status === 'requires_action' || job?.status === 'running') {
        if (job.status === 'running' && receipt.streamId) {
          const state = await deps.resume(receipt.streamId, job.createdAt);
          if (!state?.pendingOAuthPrompts?.length)
            return cutoff ? discordAskAnswer('', link, true) : null;
        }
        return {
          input: discordAskAnswer('', link, 'input'),
          responseMessageId: receipt.responseMessageId ?? job.metadata.responseMessageId,
        };
      }
      const messageId = receipt.responseMessageId ?? job?.metadata.responseMessageId;
      const message = messageId && (await deps.message({ user: owner, messageId }));
      const found = message && reply(message, receipt.conversationId, link, attachmentLimit);
      if (found) return found;
      // Deletion drains the paused job directly and removes its saved reply.
      if (receipt.inputShown && !job && messageId && !message)
        return { content: copy.stoppedAnswer };
      if ((job?.status === 'complete' && message && !message.unfinished) || (!job && !messageId))
        return { content: copy.emptyAnswer };
      return cutoff ? discordAskAnswer('', link, true) : null;
    },
  };
}
