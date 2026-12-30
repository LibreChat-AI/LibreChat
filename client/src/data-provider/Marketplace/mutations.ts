import { v4 as uuid } from 'uuid';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, MutationKeys, dataService, ResourceType } from 'librechat-data-provider';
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

/** A grant changes the visibility the server computes for a listing, which the views and Promote read. */
export function invalidateListings(queryClient: QueryClient) {
  void queryClient.invalidateQueries([QueryKeys.agents, { unlisted: 1 }]);
  return Promise.all(
    [
      QueryKeys.listings,
      QueryKeys.listing,
      QueryKeys.listingReviews,
      QueryKeys.promotedListings,
    ].map((key) => queryClient.invalidateQueries([key])),
  );
}

/**
 * An approval can share the listing on the server. The share dialog reads its permissions without
 * refetch on mount, so a copy nobody shows is dropped: it would offer sharing that is already on.
 */
export function invalidateSharing(queryClient: QueryClient) {
  const permissions = [QueryKeys.resourcePermissions, ResourceType.LISTING];
  queryClient.removeQueries({ queryKey: permissions, type: 'inactive' });
  return Promise.all(
    [
      permissions,
      [QueryKeys.effectivePermissions, ResourceType.LISTING],
      [QueryKeys.effectivePermissions, 'all', ResourceType.LISTING],
    ].map((queryKey) => queryClient.invalidateQueries(queryKey)),
  );
}

/**
 * Everything an install, update or uninstall can change: the listing views and the copy it made.
 * Without a kind, the copies of every kind are refreshed.
 */
export function invalidate(queryClient: QueryClient, id?: string, kind?: ListingKind) {
  /** An agent's install also makes copies of the skills and MCP servers it depends on. */
  const dependencies: QueryKeys[] = kind === 'agent' ? [...COPIES.skill, ...COPIES.mcpServer] : [];
  const copies = kind ? [...COPIES[kind], ...dependencies] : Object.values(COPIES).flat();
  const keys = [
    [QueryKeys.listings],
    [QueryKeys.listing],
    [QueryKeys.promotedListings],
    /** An agent's dependencies are listings too: their install statuses change with it. */
    id == null || kind === 'agent' ? [QueryKeys.listingInstall] : [QueryKeys.listingInstall, id],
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

/** A caller holds one key across retries of the same request, so a retry makes no second copy. */
export const useInstallListingMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({
      id,
      versionId,
      dependencies,
      idempotencyKey,
    }: {
      id: string;
      kind?: ListingKind;
      /** The version the user reviewed; the server refuses a different one. */
      versionId?: string;
      /** The version each dependency was shown at, by listing id. */
      dependencies?: Record<string, string>;
      idempotencyKey?: string;
    }) =>
      dataService.installListing(id, {
        idempotencyKey: idempotencyKey ?? uuid(),
        versionId,
        dependencies,
      }),
    {
      mutationKey: [MutationKeys.installListing],
      onSuccess: (data: TListingInstall, { id }) => {
        queryClient.setQueryData([QueryKeys.listingInstall, id], data);
      },
      /* A lost or refused response may still have changed the server: refetch either way. */
      onSettled: (_data, _error, { id, kind }) => invalidate(queryClient, id, kind),
    },
  );
};

export const useUninstallListingMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({
      id,
      deleteCopy,
      targetId,
    }: {
      id: string;
      kind?: ListingKind;
      deleteCopy?: boolean;
      /** The copy the caller saw; the server refuses if a reinstall replaced it since. */
      targetId?: string;
    }) =>
      dataService.uninstallListing(id, {
        deleteCopy: deleteCopy === true,
        ...(targetId && { targetId }),
      }),
    {
      mutationKey: [MutationKeys.uninstallListing],
      onSettled: (_data, _error, { id, kind }) => invalidate(queryClient, id, kind),
    },
  );
};

export const useUpdateListingInstallMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({
      id,
      versionId,
      dependencies,
    }: {
      id: string;
      kind?: ListingKind;
      versionId?: string;
      dependencies?: Record<string, string>;
    }) => dataService.updateListingInstall(id, { versionId, dependencies }),
    {
      mutationKey: [MutationKeys.updateListingInstall],
      onSuccess: (data: TListingInstall, { id }) => {
        queryClient.setQueryData([QueryKeys.listingInstall, id], data);
      },
      onSettled: (_data, _error, { id, kind }) => invalidate(queryClient, id, kind),
    },
  );
};

export const useReportListingMutation = () =>
  useMutation(
    ({ id, ...body }: { id: string } & TReportListingRequest) =>
      dataService.reportListing(id, body),
    { mutationKey: [MutationKeys.reportListing] },
  );
