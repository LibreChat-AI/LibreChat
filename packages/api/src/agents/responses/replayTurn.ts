import { AIMessage, isAIMessage, isToolMessage } from '@librechat/agents/langchain/messages';
import {
  inspectProviderMessageProvenance,
  inspectProviderSourceMessageIds,
  setFreshProviderMessageProvenance,
} from '@librechat/agents';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { InputItem } from './types';

/** Nonnegative entries are UTF-16 text lengths. Each marker consumes the next block of its kind. */
export const nativeToolPosition = -1;
export const nativeReasoningPosition = -2;

type TurnLayout = { anchor: string; callIds?: string[]; order?: number[]; source?: string };

function visibleText(message: AIMessage): string | undefined {
  const { content } = message;
  if (typeof content === 'string') return content;
  if (content.some((part) => part.type !== 'text' || typeof part.text !== 'string')) return;
  return content.map((part) => part.text).join('');
}
type Anchor = (message: Pick<AIMessage, 'content' | 'tool_calls'>) => string | undefined;

/**
 * Restore only the assistant segments identified by authenticated, ordered call IDs and the complete digest.
 * Returns the layouts that do not fit the messages; with any of those, no message is changed.
 */
export function restoreSignedToolTurns<T extends TurnLayout>(
  messages: BaseMessage[],
  layouts: T[],
  anchor: Anchor,
): T[] {
  const turns = new Map(
    layouts
      .filter((layout) => layout.callIds?.length)
      .map((layout) => [JSON.stringify([layout.source, layout.anchor]), layout]),
  );
  if (!turns.size) return [];
  const locations = new Map<string | undefined, Map<string, number>>();
  for (const layout of turns.values()) locations.set(layout.source, new Map());
  const stored = [...locations.keys()].some((source) => source !== undefined);
  const sourceIds = new Map<AIMessage, Set<string>>();
  for (const [index, message] of messages.entries()) {
    if (!isAIMessage(message)) continue;
    const ids = stored ? inspectProviderSourceMessageIds(message) : undefined;
    const sources = ids?.status === 'valid' ? new Set(ids.sourceMessageIds) : new Set<string>();
    if (sources.size) sourceIds.set(message, sources);
    for (const source of [undefined, ...sources]) {
      const positions = locations.get(source);
      if (!positions) continue;
      for (const call of message.tool_calls ?? [])
        if (call.id) positions.set(call.id, positions.has(call.id) ? -1 : index);
    }
  }
  const replacements = new Map<BaseMessage, AIMessage | null>();
  const claims = new Map<BaseMessage, T>();
  const failed = new Set<T>();
  const merge = (layout: T): boolean => {
    const { anchor: expected, source } = layout;
    const ids = layout.callIds!;
    const positions = locations.get(source)!;
    const owns = (message: AIMessage) => !source || sourceIds.get(message)?.has(source);
    const first = positions.get(ids[0]);
    const last = positions.get(ids[ids.length - 1]);
    if (first == null || last == null || first < 0 || last < first || last - first > ids.length * 3)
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
      if (!isAIMessage(message) || !owns(message) || visibleText(message) === undefined)
        return false;
      if (!message.tool_calls?.length) {
        if (!layout.order || !message.content.length) return false;
        pieces.push(message);
        continue;
      }
      if (
        collected.size &&
        (collected.size !== results.size || (!layout.order && message.content.length))
      )
        return false;
      pieces.push(message);
      const aliases = message.additional_kwargs.__openai_function_call_ids__ as
        | Record<string, string>
        | undefined;
      for (const call of message.tool_calls) {
        if (
          !call.id ||
          call.id !== ids[calls.length] ||
          positions.get(call.id) !== index ||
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
    const preceding = messages[first - 1];
    let after = last + 1;
    while (after < messages.length && isToolMessage(messages[after]) && after - last <= ids.length)
      after++;
    const following = messages[after];
    const plain = (message?: BaseMessage): message is AIMessage =>
      !!message &&
      isAIMessage(message) &&
      !!owns(message) &&
      !message.tool_calls?.length &&
      !!visibleText(message);
    const originalOffsets: number[] = [];
    let total = 0;
    for (const part of layout.order ?? []) {
      if (part === nativeToolPosition) originalOffsets.push(total);
      else if (part >= 0) total += part;
    }
    const candidates = [pieces];
    if (plain(preceding)) candidates.push([preceding, ...pieces]);
    if (
      originalOffsets.length &&
      originalOffsets[originalOffsets.length - 1] < total &&
      plain(following)
    )
      candidates.push(...candidates.map((candidate) => [...candidate, following]));
    let selected: AIMessage[] | undefined;
    let content = '';
    for (const candidate of candidates) {
      let text = '';
      const offsets: number[] = [];
      for (const piece of candidate) {
        text += visibleText(piece);
        for (const _call of piece.tool_calls ?? []) offsets.push(text.length);
      }
      if (
        layout.order &&
        (text.length !== total ||
          (!offsets.every((offset) => offset === total) &&
            !offsets.every((offset, index) => offset === originalOffsets[index])))
      )
        continue;
      if (anchor({ content: text, tool_calls: calls }) !== expected) continue;
      if (selected) return false;
      selected = candidate;
      content = text;
    }
    if (!selected) return false;
    const rivals = selected.flatMap((message) => claims.get(message) ?? []);
    if (rivals.length) {
      for (const rival of rivals) failed.add(rival);
      return false;
    }
    if (selected.length === 1) return true;
    const merged = new AIMessage({
      content,
      tool_calls: calls,
      ...(Object.keys(itemIds).length && {
        additional_kwargs: { __openai_function_call_ids__: itemIds },
      }),
    });
    const lineage = selected.map(inspectProviderMessageProvenance);
    if (lineage.some((entry) => entry.status === 'invalid')) return false;
    if (lineage.every((entry) => entry.status === 'valid')) {
      setFreshProviderMessageProvenance(
        merged,
        lineage.flatMap((entry) => entry.provenance.parts),
      );
    }
    for (const piece of selected) {
      replacements.set(piece, null);
      claims.set(piece, layout);
    }
    replacements.set(selected[0], merged);
    return true;
  };
  for (const layout of turns.values()) if (!merge(layout)) failed.add(layout);
  if (failed.size) return [...failed];
  if (replacements.size) {
    let next = 0;
    for (const message of messages) {
      const replacement = replacements.get(message);
      if (replacement !== null) messages[next++] = replacement ?? message;
    }
    messages.length = next;
  }
  return [];
}

/** Pairing by ID later moves results beside their calls. Check public turn boundaries before that move. */
export function crossedToolResultBoundaries(input: InputItem[]): Set<string> {
  let turn = 0;
  const calls = new Map<string, number>();
  const invalid = new Set<string>();
  for (const item of input) {
    if ('role' in item && item.role !== 'assistant') turn++;
    else if (item.type === 'function_call') calls.set(item.call_id, turn);
    else if (item.type === 'function_call_output' && calls.get(item.call_id) !== turn)
      invalid.add(item.call_id);
  }
  return invalid;
}
