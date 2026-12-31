import { createHmac } from 'node:crypto';
import {
  VISUAL_LANGUAGE,
  describeVisual,
  readVisual,
  visualToMarkdown,
} from 'librechat-data-provider';
import type { RunTrigger } from '~/agents/authority/trigger';
import { readRunTrigger } from '~/agents/authority/trigger';
import { replaceCodeBlocks } from '~/utils/markdown';
import { isTriggered } from '~/agents/chat/origin';

export interface DiscordTriggerRequest {
  body?: {
    agentTrigger?: { event?: { type?: string; source?: { type?: string } } };
    agentCompletion?: { trigger?: unknown };
    agentEventDelivery?: { trigger?: unknown };
  };
}
export function isDiscordAsk(req: DiscordTriggerRequest): boolean {
  const event = req.body?.agentTrigger?.event;
  return isTriggered(req) && event?.type === 'discord.ask' && event.source?.type === 'discord';
}
function isDiscordAskTrigger(trigger?: RunTrigger): boolean {
  return (
    trigger?.delivery?.event.type === 'discord.ask' ||
    trigger?.origin?.delivery?.event.type === 'discord.ask'
  );
}
function hasInheritedDiscordAsk(body: DiscordTriggerRequest['body']): boolean {
  for (const holder of [body?.agentCompletion, body?.agentEventDelivery]) {
    try {
      if (isDiscordAskTrigger(readRunTrigger(holder))) return true;
    } catch {
      // Malformed trigger markers are refused by downstream authority parsing.
    }
  }
  return false;
}
export function discordAskTitle(prompt: string): string {
  const words = prompt.trim().split(/\s+/u).slice(0, 8).join(' ');
  return 'Discord: ' + Array.from(words).slice(0, 64).join('');
}
/**
 * Apply the standard user memory opt-out only to this authenticated trigger request. Answers
 * whether a Discord message began its work.
 */
export function applyDiscordAskMemoryPolicy(
  req: DiscordTriggerRequest & {
    user?: { personalization?: { memories?: boolean } };
  },
  restored?: RunTrigger,
): boolean {
  const admitted = isDiscordAsk(req);
  const completed = isTriggered(req) && hasInheritedDiscordAsk(req.body);
  const resumed = isDiscordAskTrigger(restored);
  if (!admitted && !completed && !resumed) return false;
  if (req.user) {
    req.user = { ...req.user, personalization: { ...req.user.personalization, memories: false } };
  }
  return true;
}

type AskOrigin = { applicationId: string; eventId: string };

/** The chat controller scopes clientRequestId to the owner when it admits a new conversation. */
export function discordAskTurn(
  key: Buffer,
  event: AskOrigin,
  prompt: string,
): { clientRequestId: string; conversationId: 'new'; title: string; text: string } {
  const request = createHmac('sha256', key)
    .update('discord-ask\0')
    .update(event.applicationId)
    .update('\0')
    .update(event.eventId)
    .digest('hex');
  return {
    clientRequestId: request,
    conversationId: 'new' as const,
    title: discordAskTitle(prompt),
    text: prompt,
  };
}

export interface DiscordAskInput {
  prompt: string;
  public: boolean;
}

/** Discord supplies named, typed options. Reject duplicates and unsupported fields. */
export function parseDiscordAskOptions(
  options: readonly { name: string; type: number; value: unknown }[],
): DiscordAskInput | null {
  let prompt: string | undefined;
  let visible: boolean | undefined;
  for (const option of options) {
    if (
      option.name === 'prompt' &&
      option.type === 3 &&
      typeof option.value === 'string' &&
      prompt === undefined
    ) {
      prompt = option.value.trim();
    } else if (
      option.name === 'public' &&
      option.type === 5 &&
      typeof option.value === 'boolean' &&
      visible === undefined
    ) {
      visible = option.value;
    } else {
      return null;
    }
  }
  return prompt && prompt.length <= 6000 ? { prompt, public: visible ?? false } : null;
}

/** Discord draws no visuals: one that an agent wrote is said in words, with its values. */
function visualInWords(block: string): string {
  const text = describeVisual(readVisual(block));
  return text ? visualToMarkdown(text) : ['```', block, '```'].join('\n');
}

/** One edit of the original response can be retried without duplicating a follow-up. */
export function discordAskAnswer(
  source: string,
  continuation: URL,
  cutoff: boolean | 'input' | 'artifact',
  attachmentLimit: number = 1024 * 1024,
): { content: string; attachment?: string } {
  const link = '<' + continuation.href + '>';
  const footerFor = (prefix: string, reserved = 0) => {
    if (link.length > 2000)
      throw new RangeError('Discord continuation URL exceeds the message limit');
    return reserved + prefix.length + link.length <= 2000 ? prefix + link : link;
  };
  if (cutoff === 'input') return { content: footerFor('Respond in LibreChat: ') };
  const answer = replaceCodeBlocks(source, VISUAL_LANGUAGE, visualInWords);
  const tooLarge = answer.length > 2000 && Buffer.byteLength(answer) > attachmentLimit;
  let note = '';
  if (cutoff === 'artifact') note = 'View file or image in LibreChat: ';
  else if (cutoff) note = 'Open the conversation in LibreChat: ';
  else if (tooLarge) note = 'Read full answer in LibreChat: ';
  const separator = answer && note ? '\n\n' : '';
  const linkFooter = note ? footerFor(note, separator ? separator.length + 1 : 0) : '';
  const available = 2000 - linkFooter.length - separator.length;
  const budget = Math.max(0, available);
  const footer = (budget ? separator : '') + linkFooter;
  if (answer.length <= budget) return { content: answer + footer };
  let end = budget - 1;
  if (/[\uD800-\uDBFF]/.test(answer[end - 1])) end--;
  return {
    content: (budget > 0 ? answer.slice(0, end) + '…' : '') + footer,
    ...(Buffer.byteLength(answer) <= attachmentLimit && { attachment: answer }),
  };
}
