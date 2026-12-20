import { Constants, ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart, TMessage } from 'librechat-data-provider';
import gallery from '../../src/__fixtures__/gallery.json';

export const agent = { id: 'fixture-agent', name: 'Sales analyst' };

export const text = (value: string): StoredContentPart => ({
  type: ContentTypes.TEXT,
  text: value,
});

export const think = (value: string): StoredContentPart => ({
  type: ContentTypes.THINK,
  think: value,
});

type Call = {
  id: string;
  name: string;
  args: object;
  output: string;
  status?: 'completed' | 'failed' | 'cancelled';
};

export const tool = ({ id, name, args, output, status }: Call): StoredContentPart => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    id,
    name,
    args: JSON.stringify(args),
    output,
    progress: 1,
    type: ContentTypes.TOOL_CALL,
    runStepStatus: status ?? 'completed',
  },
});

const start = Date.parse('2026-11-24T12:00:00.000Z');

type Turn = { prompt: string; reply: StoredContentPart[] } & Partial<
  Pick<TMessage, 'attachments' | 'unfinished' | 'finish_reason'>
>;

/** A saved conversation of these turns, one prompt and one reply each, a minute apart. */
export function converse(conversationId: string, turns: Turn[]): TMessage[] {
  return turns.flatMap(({ prompt, reply, ...fields }, turn): TMessage[] => {
    const promptId = `${conversationId}-prompt-${turn}`;
    return [
      {
        messageId: promptId,
        conversationId,
        parentMessageId: turn === 0 ? Constants.NO_PARENT : `${conversationId}-reply-${turn - 1}`,
        isCreatedByUser: true,
        sender: 'User',
        text: prompt,
        createdAt: new Date(start + turn * 60_000).toISOString(),
      },
      {
        messageId: `${conversationId}-reply-${turn}`,
        conversationId,
        parentMessageId: promptId,
        isCreatedByUser: false,
        sender: agent.name,
        endpoint: 'agents',
        model: agent.id,
        text: '',
        finish_reason: 'stop',
        createdAt: new Date(start + turn * 60_000 + 5_000).toISOString(),
        content: reply,
        ...fields,
      },
    ];
  });
}

type StoredPart = (typeof gallery.messages)[number]['content'];

/** The stored conversation the package's render tests use, as typed turns. */
function stored(content: StoredPart): StoredContentPart[] {
  return (content ?? []).map((part) => {
    if (!('tool_call' in part) || !part.tool_call) return text(part.text ?? '');
    const { id, name, args, output } = part.tool_call;
    return tool({ id, name, args: JSON.parse(args), output });
  });
}

export const saved = {
  title: gallery.title,
  prompt: gallery.messages[0].text,
  reply: stored(gallery.messages[1].content),
};
