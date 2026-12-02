import { createHmac } from 'node:crypto';
import type { AdmittedInteraction } from './commands';

type AskOrigin = Pick<AdmittedInteraction, 'applicationId' | 'eventId'>;

/** The chat controller scopes clientRequestId to the owner when it admits a new conversation. */
export function discordAskTurn(key: Buffer, event: AskOrigin, prompt: string) {
  const request = createHmac('sha256', key)
    .update('discord-ask\0')
    .update(event.applicationId)
    .update('\0')
    .update(event.eventId)
    .digest('hex');
  const words = prompt.trim().split(/\s+/u).slice(0, 8).join(' ');
  return {
    clientRequestId: request,
    conversationId: 'new' as const,
    title: 'Discord: ' + Array.from(words).slice(0, 64).join(''),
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

/** One edit of the original response can be retried without duplicating a follow-up. */
export function discordAskAnswer(
  answer: string,
  continuation: URL,
  cutoff: boolean,
): { content: string; attachment?: string } {
  const escaped = answer.replace(/@/g, '@\u200b');
  const footer = cutoff ? '\n\n' + '[Continue in LibreChat](<' + continuation.href + '>)' : '';
  const budget = 2000 - footer.length;
  if (budget <= 1) throw new RangeError('Discord continuation URL exceeds the message limit');
  if (escaped.length <= budget) return { content: escaped + footer };
  let end = budget - 1;
  if (/[\uD800-\uDBFF]/.test(escaped[end - 1])) end--;
  return { content: escaped.slice(0, end) + '…' + footer, attachment: escaped };
}
