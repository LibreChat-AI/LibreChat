import { atomFamily } from 'jotai/utils';
import { atom, useAtomValue, useStore } from 'jotai';
import type { PrimitiveAtom } from 'jotai';
import type { ExtendedFile } from '../../core/files';
import type { Family } from '../steer/family';

/** Files staged in one chat pane's composer, keyed by file id, per pane index. */
export const filesFamily: Family<
  Map<string, ExtendedFile>,
  PrimitiveAtom<Map<string, ExtendedFile>>,
  string | number
> = atomFamily((_index: string | number) => atom<Map<string, ExtendedFile>>(new Map()));

/**
 * Files staged in a pane, read from the store at render time, for the same reason as
 * `useIsSubmitting`: a render triggered by another state library can otherwise see this map
 * one commit old beside a fresh submitting flag, and a send that emptied the map in the same
 * task (a dictation send) would autosave the sent files back as the next draft. The
 * subscription still re-renders the caller when the map changes.
 */
export function useFiles(index: string | number): Map<string, ExtendedFile> {
  const store = useStore();
  useAtomValue(filesFamily(index));
  return store.get(filesFamily(index));
}

/**
 * The conversation whose composer staged a pane's files. A pane that shows one conversation
 * after another keeps its file map between them, so whoever puts a conversation in the pane
 * compares it with this and empties the map for a new one.
 */
export const filesOwnerFamily: Family<
  string | null,
  PrimitiveAtom<string | null>,
  string | number
> = atomFamily((_index: string | number) => atom<string | null>(null));
