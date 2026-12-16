import { atomFamily } from 'jotai/utils';
import { atom, useAtomValue } from 'jotai';
import type { WritableAtom } from 'jotai';
import type { ResumablePane } from '../../core';
import type { Family } from '../steer/family';
import { activeGenerationCreatedAtByConvoId } from '../steer/atoms';

type Phase = 'queued' | 'started';
type Compaction = { createdAt: number; phase: Phase };

export const compactionByConvoId: Family<Compaction | null> = atomFamily((_id: string) =>
  atom<Compaction | null>(null),
);

/** A step or a sync frame can beat the POST acknowledgement to the browser. */
export const recordCompactionAtom: WritableAtom<
  null,
  Parameters<NonNullable<ResumablePane['recordCompaction']>>,
  void
> = atom(null, (get, set, id, createdAt, phase) => {
  if (get(activeGenerationCreatedAtByConvoId(id)) !== createdAt) return;
  const state = compactionByConvoId(id);
  const current = get(state);
  if (
    current?.createdAt === createdAt &&
    (current.phase === phase || current.phase === 'started')
  ) {
    return;
  }
  set(state, { createdAt, phase });
});

export function useCompactionPhase(id: string): Phase | undefined {
  const createdAt = useAtomValue(activeGenerationCreatedAtByConvoId(id));
  const state = useAtomValue(compactionByConvoId(id));
  return state?.createdAt === createdAt ? state?.phase : undefined;
}
