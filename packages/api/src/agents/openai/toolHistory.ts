import type { ChatMessage, ConvertedChatMessage, OpenAITextContentPart, ToolCall } from './types';
import { readSentReasoning } from './sentReasoning';

function isTextPart(part: unknown): part is OpenAITextContentPart {
  return (
    !!part &&
    typeof part === 'object' &&
    'type' in part &&
    part.type === 'text' &&
    'text' in part &&
    typeof part.text === 'string'
  );
}

interface Exchange {
  calls: ToolCall[];
  outputs: Map<string, ChatMessage['content']>;
}

/** Match consecutive tool messages to the assistant turn that requested them. */
export function readChatToolHistory(messages: ChatMessage[]): Map<number, Exchange> | string {
  const exchanges = new Map<number, Exchange>();
  for (let index = 0; index < messages.length; index++) {
    const assistantIndex = index;
    const assistant = messages[index];
    if (assistant.role === 'tool') {
      return `messages[${index}] requires a preceding assistant tool call`;
    }
    if (assistant.role !== 'assistant' || !assistant.tool_calls?.length) continue;
    // A final declaration has no follow-up to replay. Preserve its existing validation.
    if (index === messages.length - 1) continue;
    index++;

    const calls = assistant.tool_calls;
    const outputs = new Map<string, ChatMessage['content']>();
    const pending = new Set<string>();
    for (const call of calls) {
      if (
        !call?.id ||
        typeof call.id !== 'string' ||
        call.type !== 'function' ||
        !call.function?.name ||
        typeof call.function.name !== 'string' ||
        typeof call.function.arguments !== 'string' ||
        pending.has(call.id)
      ) {
        return `messages[${assistantIndex}] requires distinct, valid function calls`;
      }
      pending.add(call.id);
    }
    while (messages[index]?.role === 'tool') {
      const { tool_call_id, content } = messages[index];
      if (!tool_call_id || !pending.delete(tool_call_id)) {
        return `messages[${index}].tool_call_id must match an unanswered call on the preceding assistant turn`;
      }
      if (typeof content !== 'string' && !(Array.isArray(content) && content.every(isTextPart))) {
        return `messages[${index}].content must be a string or an array of text parts`;
      }
      outputs.set(
        tool_call_id,
        typeof content === 'string'
          ? content
          : content.map((part) => ({
              type: 'text' as const,
              text: part.text,
            })),
      );
      index++;
    }
    if (pending.size !== 0) return `messages[${assistantIndex}] is missing a tool result`;
    exchanges.set(assistantIndex, { calls, outputs });
    index--;
  }
  return exchanges;
}

/** The SDK formats paired tool content on an assistant message into AI and tool messages, with the
 *  reasoning before them if a model of the run wants that back (`reasoning`). */
export function replayChatToolHistory(
  original: ChatMessage[],
  converted: ConvertedChatMessage[],
  { reasoning = false }: { reasoning?: boolean } = {},
): ConvertedChatMessage[] {
  const exchanges = readChatToolHistory(original);
  if (typeof exchanges === 'string') throw new Error(exchanges);
  if (exchanges.size === 0) return converted;
  return converted.flatMap((message, index) => {
    if (message.role === 'tool') return [];
    const exchange = exchanges.get(index);
    if (!exchange) return [message];
    const content = Array.isArray(message.content) ? [...message.content] : [];
    const think = reasoning ? readSentReasoning(original[index]) : undefined;
    if (think) content.unshift({ type: 'think', think });
    if (typeof message.content === 'string' && message.content.length > 0) {
      content.push({ type: 'text', text: message.content });
    }
    for (const call of exchange.calls) {
      content.push({
        type: 'tool_call',
        tool_call: {
          id: call.id,
          name: call.function.name,
          args: call.function.arguments,
          output: exchange.outputs.get(call.id),
        },
      });
    }
    return [{ role: message.role, content, ...(message.name && { name: message.name }) }];
  });
}
