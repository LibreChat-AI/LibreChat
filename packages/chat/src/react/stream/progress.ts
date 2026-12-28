import { atomFamily } from 'jotai/utils';
import { atom, useAtomValue } from 'jotai';
import type { useStore } from 'jotai';
import type { ToolProgress } from '../../core/parts/progress';
import type { EventApplierEffect } from '../../core/apply';
import type { Family } from '../steer/family';
import { ptcTraceKey } from './ptc';

/**
 * What a running tool last reported (`on_tool_progress`), by {@link ptcTraceKey}. It is there only
 * while the call runs and is not part of the message: a finished call shows its result.
 */
export const toolProgressFamily: Family<ToolProgress | null> = atomFamily((_key: string) =>
  atom<ToolProgress | null>(null),
);

/** Writes {@link toolProgressFamily} for the calls of one stream, and releases what they wrote. */
export type ProgressWriter = {
  /** Takes a report of a call and the end of one; every other effect is left alone. */
  apply: (effect: EventApplierEffect) => void;
  /** The stream ended, whether or not its calls did. */
  reset: () => void;
};

export function createProgressWriter(store: ReturnType<typeof useStore>): ProgressWriter {
  /** Where the progress of each running call is, by its id, so that its end can clear it. */
  const keys = new Map<string, string>();
  const clear = (toolCallId?: string): void => {
    const key = toolCallId ? keys.get(toolCallId) : undefined;
    if (!toolCallId || key == null) return;
    keys.delete(toolCallId);
    store.set(toolProgressFamily(key), null);
    toolProgressFamily.remove(key);
  };
  return {
    apply: (effect) => {
      if (effect.type === 'sandbox-settled') clear(effect.toolCallId);
      if (effect.type !== 'tool-progress') return;
      const { messageId, event } = effect;
      const { tool_call_id, progress, total, message } = event;
      if (!tool_call_id || !messageId) return;
      const key = ptcTraceKey(messageId, tool_call_id);
      if (keys.get(tool_call_id) !== key) clear(tool_call_id);
      keys.set(tool_call_id, key);
      store.set(toolProgressFamily(key), { progress, total, message });
    },
    reset: () => [...keys.keys()].forEach((toolCallId) => clear(toolCallId)),
  };
}

export const useToolProgress = (messageId: string, toolCallId: string): ToolProgress | null =>
  useAtomValue(
    toolProgressFamily(messageId && toolCallId ? ptcTraceKey(messageId, toolCallId) : ''),
  );
