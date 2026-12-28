export interface DeleteAllOwnerConversationsDeps<TResult> {
  withFence: (
    deletion: () => Promise<TResult>,
    recoverPersistence: () => Promise<TResult>,
  ) => Promise<{ result: TResult }>;
  deletePersistence: () => Promise<TResult>;
  deleteToolCalls: (userId: string) => Promise<unknown>;
  deleteAllSharedLinks: (userId: string) => Promise<unknown>;
  settleFiles: (result: TResult) => Promise<TResult>;
}

/** Runs the fenced owner-wide conversation deletion, then cleans up owned tool calls,
 * shared links, and any trashed files in the same order for every delete-all route. */
export async function deleteAllOwnerConversations<TResult>(
  userId: string,
  deps: DeleteAllOwnerConversationsDeps<TResult>,
): Promise<TResult> {
  const fencedDeletion = await deps.withFence(deps.deletePersistence, deps.deletePersistence);
  const dbResponse = fencedDeletion.result;
  await deps.deleteToolCalls(userId);
  await deps.deleteAllSharedLinks(userId);
  return deps.settleFiles(dbResponse);
}
