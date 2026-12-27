import type { ChatMessage } from './types';

/**
 * The reasoning that a caller sends back with an answer that called tools. Models that need it,
 * such as DeepSeek's, name it `reasoning_content`. `reasoning` is OpenRouter's name for it, and the
 * one under which this API gives it out.
 */
export function readSentReasoning(message: ChatMessage): string | undefined {
  if (message.role !== 'assistant' || !message.tool_calls?.length) return;
  for (const value of [message.reasoning_content, message.reasoning]) {
    if (typeof value === 'string' && value) return value;
  }
}

/** The messages with that reasoning as text, for checks that read what a model is about to get. */
export function showSentReasoning(messages: ChatMessage[]): ChatMessage[] {
  if (!messages.some(readSentReasoning)) return messages;
  return messages.map((message) => {
    const text = readSentReasoning(message);
    if (!text) return message;
    const { content } = message;
    const rest = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
    return { ...message, content: [{ type: 'text' as const, text }, ...(rest ?? [])] };
  });
}
