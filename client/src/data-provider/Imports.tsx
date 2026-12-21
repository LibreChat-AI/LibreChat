import { atomFamily } from 'jotai/utils';
import { useAtomValue, useSetAtom } from 'jotai';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type {
  ConversationImportAction,
  ConversationImportJob,
  TUser,
} from 'librechat-data-provider';
import { createTabIsolatedAtom } from '~/store/jotai-utils';
import { useAuthContext } from '~/hooks/AuthContext';

type Change = File | { id: string; action: ConversationImportAction };

// Only a hint to resume polling after reload. The server owns the job and its contents.
const watching = atomFamily((owner: string) =>
  createTabIsolatedAtom('conversation-import:' + owner, false, 'sessionStorage'),
);
const key = (owner: string) => [QueryKeys.conversationImport, owner];

export function importAccount(user: TUser) {
  return JSON.stringify([user.tenantId, user.id]);
}

function running(job?: ConversationImportJob | null) {
  return job?.state === 'inspecting' || job?.state === 'importing' || job?.state === 'cancelling';
}

// A preview can still be confirmed in another tab or by a request whose response was lost.
function unfinished(job?: ConversationImportJob | null) {
  return job?.state === 'ready' || running(job);
}

// A response can be lost after the server has already applied the action.
function stillActionable(change: Change, job?: ConversationImportJob | null) {
  if (change instanceof File) {
    return !job;
  }
  if (change.id !== job?.id) {
    return false;
  }
  switch (change.action) {
    case 'confirm':
      return job.state === 'ready';
    case 'cancel':
      return job.state === 'inspecting' || job.state === 'ready' || job.state === 'importing';
    case 'dismiss':
      return true;
  }
}

function useStatus(owner: string, monitor = false) {
  const client = useQueryClient();
  const watch = useSetAtom(watching(owner));
  return useQuery({
    queryKey: key(owner),
    queryFn: async () => {
      const previous = client.getQueryData<{ job: ConversationImportJob | null }>(key(owner))?.job;
      const { job } = await dataService.getConversationImport();
      // Another tab can confirm and dismiss a preview between two polls.
      const replaced = unfinished(previous) && previous?.id !== job?.id;
      return { job, replaced };
    },
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchInterval: (data) => {
      if (running(data?.job)) {
        return 800;
      }
      // A lost confirmation can leave the monitor with a stale preview until a read succeeds.
      return monitor || data?.job?.state === 'ready' ? 3000 : false;
    },
    retry: 1,
    onSuccess: ({ job, replaced }) => {
      const active = unfinished(job);
      watch(active);
      // A resumed monitor may have a session hint but no cached job after reload.
      if (replaced || (!active && job?.imported) || (monitor && !job)) {
        for (const query of [
          QueryKeys.allConversations,
          QueryKeys.pinnedConversations,
          QueryKeys.archivedConversations,
          QueryKeys.searchConversations,
          QueryKeys.searchResults,
          QueryKeys.conversationTags,
          QueryKeys.projectConversations,
          QueryKeys.projects,
          QueryKeys.files,
          QueryKeys.fileCatalog,
          QueryKeys.filesPage,
        ]) {
          void client.invalidateQueries([query]);
        }
      }
    },
  });
}

function Monitor({ owner }: { owner: string }) {
  useStatus(owner, true);
  return null;
}

export function ImportMonitor() {
  const { user } = useAuthContext();
  const owner = user ? importAccount(user) : '';
  const active = useAtomValue(watching(owner));
  return user && active ? <Monitor key={owner} owner={owner} /> : null;
}

export function useConversationImport(owner: string) {
  const client = useQueryClient();
  const watch = useSetAtom(watching(owner));
  const status = useStatus(owner);
  const change = useMutation({
    mutationKey: [MutationKeys.conversationImport, owner],
    mutationFn: async (change: Change) => {
      if (change instanceof File) {
        const form = new FormData();
        form.append('file', change, 'export');
        return { job: await dataService.inspectConversationExport(form) };
      }
      return dataService.updateConversationImport(change.id, change.action);
    },
    onSuccess: async (data) => {
      await client.cancelQueries(key(owner));
      client.setQueryData(key(owner), data);
      if (unfinished(data.job)) {
        watch(true);
      }
    },
    onError: async (_error, change) => {
      if (!(change instanceof File) && change.action === 'confirm') {
        // Settings may have closed while the server was accepting confirmation.
        await client.cancelQueries(key(owner));
        watch(true);
      }
    },
    onSettled: () => client.invalidateQueries(key(owner)),
  });
  const failed =
    change.isError && change.variables && stillActionable(change.variables, status.data?.job);
  return { status, change, error: failed ? change.error : null };
}
