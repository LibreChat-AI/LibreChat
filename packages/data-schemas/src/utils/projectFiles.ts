import type { IChatProject, ProjectFileRef } from '~/types';

/**
 * Every file a project refers to, with the person who added it. An id nobody is recorded for
 * belongs to the project's owner.
 */
export function projectFileRefs({
  user,
  file_ids,
  contributed,
}: Pick<IChatProject, 'user' | 'file_ids' | 'contributed'>): ProjectFileRef[] {
  const adders = new Map((contributed ?? []).map((ref) => [ref.file_id, ref.user]));
  return [...new Set(file_ids ?? [])]
    .filter((file_id) => typeof file_id === 'string')
    .map((file_id) => ({ file_id, user: adders.get(file_id) ?? user }));
}

type OwnedFiles = { user: string; file_id: { $in: string[] } };

/** Matches exactly these files, each only in the library of the person it is named with. */
export function matchProjectFiles(
  refs: readonly ProjectFileRef[],
): OwnedFiles | { $or: OwnedFiles[] } {
  const byUser = new Map<string, string[]>();
  for (const { user, file_id } of refs) {
    const ids = byUser.get(user) ?? [];
    ids.push(file_id);
    byUser.set(user, ids);
  }
  const owned = [...byUser].map(([user, ids]) => ({ user, file_id: { $in: ids } }));
  return owned.length === 1 ? owned[0] : { $or: owned };
}
