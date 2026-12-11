import { AIMessage, isAIMessage, isToolMessage } from '@librechat/agents/langchain/messages';
import {
  inspectProviderMessageProvenance,
  setFreshProviderMessageProvenance,
} from '@librechat/agents';
import type { BaseMessage } from '@librechat/agents/langchain/messages';

type TurnLayout = { anchor: string; callIds?: string[] };
type Anchor = (message: Pick<AIMessage, 'content' | 'tool_calls'>) => string | undefined;

/** Restore only the assistant segments identified by authenticated, ordered call IDs and the complete digest. */
export function restoreStatelessToolTurns(
  messages: BaseMessage[],
  layouts: TurnLayout[],
  anchor: Anchor,
): boolean {
  const turns = new Map(
    layouts
      .filter((layout) => layout.callIds?.length)
      .map((layout) => [layout.anchor, layout.callIds!]),
  );
  if (!turns.size) return true;
  const locations = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    if (!isAIMessage(message)) continue;
    for (const call of message.tool_calls ?? []) {
      if (call.id) locations.set(call.id, locations.has(call.id) ? -1 : index);
    }
  }
  const replacements = new Map<BaseMessage, AIMessage | null>();
  for (const [expected, ids] of turns) {
    const first = locations.get(ids[0]);
    const last = locations.get(ids[ids.length - 1]);
    if (first == null || last == null || first < 0 || last < first || last - first > ids.length * 2)
      return false;
    const pieces: AIMessage[] = [];
    const calls: NonNullable<AIMessage['tool_calls']> = [];
    const collected = new Set<string>();
    const results = new Set<string>();
    const itemIds: Record<string, string> = Object.create(null);
    for (let index = first; index <= last; index++) {
      const message = messages[index];
      if (isToolMessage(message)) {
        if (!collected.has(message.tool_call_id) || results.has(message.tool_call_id)) return false;
        results.add(message.tool_call_id);
        continue;
      }
      if (!isAIMessage(message) || !message.tool_calls?.length) return false;
      if (pieces.length && (message.content.length || collected.size !== results.size))
        return false;
      pieces.push(message);
      const aliases = message.additional_kwargs.__openai_function_call_ids__ as
        | Record<string, string>
        | undefined;
      for (const call of message.tool_calls) {
        if (
          !call.id ||
          call.id !== ids[calls.length] ||
          locations.get(call.id) !== index ||
          collected.has(call.id)
        )
          return false;
        calls.push(call);
        collected.add(call.id);
        if (aliases && Object.prototype.hasOwnProperty.call(aliases, call.id))
          itemIds[call.id] = aliases[call.id];
      }
    }
    if (calls.length !== ids.length) return false;
    const primary = pieces[0];
    let content = primary.content;
    if (anchor({ content, tool_calls: calls }) !== expected) {
      const preceding = messages[first - 1];
      if (
        content.length ||
        !preceding ||
        !isAIMessage(preceding) ||
        preceding.tool_calls?.length ||
        !preceding.content.length
      )
        return false;
      if (
        Array.isArray(preceding.content) &&
        preceding.content.some((part) => part.type !== 'text')
      )
        return false;
      content = preceding.content;
      if (anchor({ content, tool_calls: calls }) !== expected) return false;
      pieces.unshift(preceding);
    }
    if (pieces.length === 1) continue;
    if (pieces.some((message) => replacements.has(message))) return false;
    const merged = new AIMessage({
      content,
      tool_calls: calls,
      ...(Object.keys(itemIds).length && {
        additional_kwargs: { __openai_function_call_ids__: itemIds },
      }),
    });
    const lineage = pieces.map(inspectProviderMessageProvenance);
    if (lineage.some((entry) => entry.status === 'invalid')) return false;
    setFreshProviderMessageProvenance(
      merged,
      lineage.flatMap((entry) => (entry.status === 'valid' ? entry.provenance.parts : [])),
    );
    for (const piece of pieces) replacements.set(piece, null);
    replacements.set(pieces[0], merged);
  }
  if (replacements.size) {
    let next = 0;
    for (const message of messages) {
      const replacement = replacements.get(message);
      if (replacement !== null) messages[next++] = replacement ?? message;
    }
    messages.length = next;
  }
  return true;
}
