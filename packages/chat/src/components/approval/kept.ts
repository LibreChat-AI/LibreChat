import { atom } from 'jotai';
import type { Agents } from 'librechat-data-provider';
import type { PrimitiveAtom, useStore } from 'jotai';
import type { AskAnswerStatus } from '../../react/parts/ask';
import { approvalTextAtom } from '../../react/parts/unsent';

type Store = ReturnType<typeof useStore>;

export interface RequestDraft {
  /** The field that is open. */
  field: 'edit' | 'respond' | null;
  editText: string;
  responseText: string;
}

/** What a stop was answered with while its answer is on the way, as the provider holds it. */
export interface KeptStop {
  decisions: Map<string, Agents.ToolApprovalResolution>;
  fields: Map<string, RequestDraft['field']>;
  status: AskAnswerStatus;
}

/** The answers on their way, by stop. The provider goes with its chat, and an answer can fail after
 *  that, so this copy is what the person finds on coming back. */
export const keptStopsAtom: PrimitiveAtom<Record<string, KeptStop>> = atom<
  Record<string, KeptStop>
>({});

/** Whether an answer in words is still what the person wrote for that call. */
export const isCurrent = (
  { decision, responseText }: Agents.ToolApprovalResolution,
  text?: string,
): boolean => decision !== 'respond' || text == null || text.trim() === responseText;

export const keepStop = (store: Store, actionId: string, stop: KeptStop): void =>
  store.set(keptStopsAtom, (all) => ({ ...all, [actionId]: stop }));

export const dropStop = (store: Store, actionId: string): void =>
  store.set(keptStopsAtom, ({ [actionId]: _gone, ...others }) => others);

/** The answer did not get through. Words that were changed on its way are undecided again. Says
 *  whether there is something to come back to. */
export function failStop(store: Store, actionId: string, status: AskAnswerStatus): boolean {
  const stop = store.get(keptStopsAtom)[actionId];
  if (stop == null) return false;
  if (status === 'expired') {
    keepStop(store, actionId, { ...stop, status });
    return false;
  }
  const notes = store.get(approvalTextAtom)[actionId];
  stop.decisions.forEach((decision, call) => {
    if (!isCurrent(decision, notes?.[`${call}:responseText`])) stop.decisions.delete(call);
  });
  keepStop(store, actionId, { ...stop, status });
  return true;
}
