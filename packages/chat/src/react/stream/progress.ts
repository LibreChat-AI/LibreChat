import { atomFamily } from 'jotai/utils';
import { atom, useAtomValue } from 'jotai';
import type { ToolProgress } from '../../core/parts/progress';
import type { Family } from '../steer/family';
import { ptcTraceKey } from './ptc';

/**
 * What a running tool last reported (`on_tool_progress`), by {@link ptcTraceKey}. It is there only
 * while the call runs and is not part of the message: a finished call shows its result.
 */
export const toolProgressFamily: Family<ToolProgress | null> = atomFamily((_key: string) =>
  atom<ToolProgress | null>(null),
);

export const useToolProgress = (messageId: string, toolCallId: string): ToolProgress | null =>
  useAtomValue(
    toolProgressFamily(messageId && toolCallId ? ptcTraceKey(messageId, toolCallId) : ''),
  );
