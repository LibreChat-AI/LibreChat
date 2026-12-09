import { v4 as uuid } from 'uuid';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ListingKind, TListingInstall, TReportListingRequest } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';

/** What each kind's copy lives in, beyond the listing views. */
const COPIES: Record<ListingKind, QueryKeys[]> = {
  agent: [QueryKeys.agents, QueryKeys.marketplaceAgents, QueryKeys.agent, QueryKeys.actions],
  skill: [
    QueryKeys.skills,
    QueryKeys.skillStates,
    QueryKeys.skill,
    QueryKeys.skillFiles,
    QueryKeys.skillFileContent,
  ],
  mcpServer: [QueryKeys.mcpServers, QueryKeys.mcpTools],
  prompt: [
    QueryKeys.promptGroups,
    QueryKeys.allPromptGroups,
    QueryKeys.promptGroup,
    QueryKeys.prompts,
    QueryKeys.promptGroupContent,
    QueryKeys.promptGroupRevisions,
  ],
};

/**
 * Everything an install, update or uninstall can change: the listing views and the copy it made.
 * Without a kind, the copies of every kind are refreshed.
 */
export function invalidate(queryClient: QueryClient, id: string, kind?: ListingKind) {
  /** An agent's install also makes copies of the skills and MCP servers it depends on. */
  const dependencies: QueryKeys[] = kind === 'agent' ? [...COPIES.skill, ...COPIES.mcpServer] : [];
  const copies = kind ? [...COPIES[kind], ...dependencies] : Object.values(COPIES).flat();
  const keys = [
    [QueryKeys.listings],
    [QueryKeys.listing],
    [QueryKeys.promotedListings],
    /** An agent's dependencies are listings too: their install statuses change with it. */
    kind === 'agent' ? [QueryKeys.listingInstall] : [QueryKeys.listingInstall, id],
    ...copies.map((key) => [key]),
  ];
  return Promise.all(
    keys.map((queryKey) =>
      queryClient.invalidateQueries(
        queryKey,
        /** Skill states and actions are read without refetch on mount, so a stale cache would stay wrong. */
        queryKey[0] === QueryKeys.skillStates || queryKey[0] === QueryKeys.actions
          ? { refetchType: 'all' }
          : undefined,
      ),
    ),
  );
}

/** A fresh key per click: a retry of the same request makes no second copy, a new click may. */
export const useInstallListingMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({
      id,
      versionId,
      idempotencyKey,
    }: {
      id: string;
      kind?: ListingKind;
      /** The version the user reviewed; the server refuses a different one. */
      versionId?: string;
      idempotencyKey?: string;
    }) => dataService.installListing(id, { idempotencyKey: idempotencyKey ?? uuid(), versionId }),
    {
      onSuccess: (data: TListingInstall, { id, kind }) => {
        queryClient.setQueryData([QueryKeys.listingInstall, id], data);
        return invalidate(queryClient, id, kind);
      },
    },
  );
};

export const useUninstallListingMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ id, deleteCopy }: { id: string; kind?: ListingKind; deleteCopy?: boolean }) =>
      dataService.uninstallListing(id, { deleteCopy: deleteCopy === true }),
    { onSuccess: (_data, { id, kind }) => invalidate(queryClient, id, kind) },
  );
};

export const useUpdateListingInstallMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ id, versionId }: { id: string; kind?: ListingKind; versionId?: string }) =>
      dataService.updateListingInstall(id, { versionId }),
    {
      onSuccess: (data: TListingInstall, { id, kind }) => {
        queryClient.setQueryData([QueryKeys.listingInstall, id], data);
        return invalidate(queryClient, id, kind);
      },
    },
  );
};

export const useReportListingMutation = () =>
  useMutation(({ id, ...body }: { id: string } & TReportListingRequest) =>
    dataService.reportListing(id, body),
  );
