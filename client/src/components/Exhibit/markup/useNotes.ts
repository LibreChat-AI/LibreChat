import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TArtifact, TArtifactNoteList, TKeepArtifactNotes } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { artifactError } from '~/data-provider/Exhibits';

/**
 * What people have kept on the artifact, on all its versions. Here and not with the other requests,
 * which everybody loads with the app.
 */
export const useArtifactNotesQuery = (id: string) =>
  useQuery<TArtifactNoteList>(
    [QueryKeys.artifactNotes, id],
    () => dataService.getArtifactNotes(id),
    { retry: false },
  );

/** Writes the notes that are on an artifact now, and whether there are any. */
function tellNotes(client: QueryClient, id: string, { notes }: TArtifactNoteList) {
  client.setQueryData<TArtifactNoteList>([QueryKeys.artifactNotes, id], { notes });
  client.setQueryData<TArtifact | null>(
    [QueryKeys.artifact, id],
    (known) => known && { ...known, isNoted: notes.length > 0 || undefined },
  );
}

/** Keeps notes on a version, for everybody who sees the artifact. */
export const useKeepArtifactNotesMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<TArtifactNoteList, unknown, { version: number; notes: TKeepArtifactNotes }>(
    ({ version, notes }) => dataService.keepArtifactNotes(id, version, notes),
    {
      onSuccess: (list) => tellNotes(client, id, list),
      /** The right to do so may have ended. */
      onError: () => void client.invalidateQueries([QueryKeys.artifact, id]),
    },
  );
};

export const useDeleteArtifactNoteMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<void, unknown, string>(
    async (noteId) => {
      try {
        await dataService.deleteArtifactNote(id, noteId);
      } catch (error) {
        /** Somebody else was faster. */
        if (artifactError(error)?.code !== 'note_not_found') {
          throw error;
        }
      }
    },
    {
      onSuccess: (_answer, noteId) => {
        const known = client.getQueryData<TArtifactNoteList>([QueryKeys.artifactNotes, id]);
        const notes = known?.notes.filter((note) => note.noteId !== noteId) ?? [];
        tellNotes(client, id, { notes });
      },
      onError: () => void client.invalidateQueries([QueryKeys.artifactNotes, id]),
    },
  );
};
