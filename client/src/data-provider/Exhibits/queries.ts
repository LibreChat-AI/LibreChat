import { QueryKeys, PermissionBits, dataService } from 'librechat-data-provider';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  TArtifact,
  TPublicArtifact,
  TChatArtifacts,
  TArtifactAddress,
  TArtifactLinkState,
  TArtifactHiddenPlaces,
  TArtifactList,
  TArtifactLive,
  TArtifactView,
  TArtifactListParams,
  TArtifactVersionRef,
  TArtifactVersionList,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { isArtifactGone } from './errors';

/** A file as text. `bom`: the stored bytes begin with a byte order mark, which `text` leaves out. */
export type TArtifactFileText = { text: string | null; bom: boolean };

/** The public link of an artifact. Only for people who may share it. */
export const useArtifactLinkQuery = (id: string, enabled: boolean) =>
  useQuery<TArtifactLinkState>(
    [QueryKeys.artifactLink, id],
    () => dataService.getArtifactLink(id),
    { enabled, retry: false, refetchOnWindowFocus: false },
  );

/** What visitors would not see in a version. Asked anew each time: links and rights change. */
export const useArtifactHiddenQuery = (id: string, version: TArtifactVersionRef) =>
  useQuery<TArtifactHiddenPlaces>(
    [QueryKeys.artifactLink, id, 'hidden', version],
    () => dataService.getArtifactHidden(id, version),
    { retry: false, cacheTime: 0, refetchOnWindowFocus: false },
  );

/**
 * What a public link shows, without sign-in. Asked again only when the address ends: a new one
 * loads the page again.
 */
export const usePublicArtifactQuery = (linkId: string) =>
  useQuery<TPublicArtifact>(
    [QueryKeys.publicArtifact, linkId],
    () => dataService.getPublicArtifact(linkId),
    {
      retry: false,
      cacheTime: 0,
      staleTime: Infinity,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  );

/**
 * One artifact of a shared chat. Asked each time it is opened, because the chat may have stopped
 * sharing it, and again when the address ends.
 */
export const useSharedArtifactQuery = (shareId: string, artifactId: string, version: number) =>
  useQuery<TPublicArtifact>(
    [QueryKeys.sharedArtifact, shareId, artifactId, version],
    () => dataService.getSharedArtifact(shareId, artifactId, version),
    {
      retry: false,
      cacheTime: 0,
      staleTime: Infinity,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  );

/** How many artifacts a chat shows up to a message, and how many of them the person may share. */
export const useChatArtifactsQuery = (conversationId: string, targetMessageId?: string) =>
  useQuery<TChatArtifacts>(
    [QueryKeys.chatArtifacts, conversationId, targetMessageId],
    () => dataService.getChatArtifacts(conversationId, targetMessageId),
    { retry: false, keepPreviousData: false, refetchOnWindowFocus: false },
  );

/** Going from the page inside the panel to the chat counts as coming back, so not each time. */
const FRESH_MS = 5_000;

/**
 * Writes what an answer says about the artifact. It counts from when it was asked, and gives way to
 * the answer to what was asked later.
 */
export function tellArtifact(
  client: QueryClient,
  id: string,
  askedAt: number,
  answer: (known: TArtifact | null | undefined) => TArtifact | null | undefined,
) {
  const key = [QueryKeys.artifact, id];
  if ((client.getQueryState(key)?.dataUpdatedAt ?? 0) <= askedAt) {
    client.setQueryData<TArtifact | null>(key, answer, { updatedAt: askedAt });
  }
}

/**
 * Where a version can be seen. Asked again each time a version is opened, because access may have
 * ended, and never by itself: a new address loads the page again and loses what was done in it.
 */
export const useArtifactAddressQuery = (id: string, version: TArtifactVersionRef) => {
  const client = useQueryClient();
  return useQuery<TArtifactAddress>(
    [QueryKeys.artifactView, id, version],
    async () => {
      const key = [QueryKeys.artifact, id];
      const askedAt = Date.now();
      /** What was asked before this must not arrive after it. */
      void client.cancelQueries(key, { exact: true });
      try {
        const address = await dataService.getArtifactAddress(id, version);
        tellArtifact(client, id, askedAt, () => address.artifact);
        return address;
      } catch (error) {
        /** A refusal is an answer about the artifact too, and is asked about again with it. */
        if (isArtifactGone(error)) {
          tellArtifact(client, id, askedAt, () => null);
        }
        throw error;
      }
    },
    {
      retry: false,
      cacheTime: 0,
      staleTime: Infinity,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  );
};

/**
 * The artifact as it is now. The address brings it along, and it is asked for again when the
 * person comes back to the window: others may have published, renamed it or ended the access.
 *
 * `null`: the person may not see it. That is an answer and no error, so that only another answer
 * replaces it. A request that fails leaves both as they are.
 */
export const useArtifactQuery = (id: string) => {
  const key = [QueryKeys.artifact, id];
  const isKnown = useQueryClient().getQueryData(key) !== undefined;
  return useQuery<TArtifact | null>(
    key,
    async () => {
      try {
        const { artifact } = await dataService.getArtifact(id);
        /** Someone who manages artifacts is told about all of them, not shown what is in them. */
        return (artifact.permissions & PermissionBits.VIEW) === 0 ? null : artifact;
      } catch (error) {
        if (isArtifactGone(error)) {
          return null;
        }
        throw error;
      }
    },
    {
      retry: false,
      enabled: isKnown,
      refetchOnMount: false,
      staleTime: FRESH_MS,
      refetchOnWindowFocus: true,
    },
  );
};

/**
 * The artifact as it is now, for a person whose `version` is no longer kept. Loaded when they ask
 * for it. Each version has its own, so a failure is not shown again at another version.
 */
export const useNewestArtifactQuery = (id: string, version: TArtifactVersionRef) =>
  useQuery<TArtifactView>([QueryKeys.artifact, id, version], () => dataService.getArtifact(id), {
    enabled: false,
    retry: false,
    cacheTime: 0,
  });

/** A page of the library. Changed last comes first, so an entry can move between two pages. */
export const useArtifactsQuery = (params: Omit<TArtifactListParams, 'limit' | 'cursor'>) =>
  useInfiniteQuery<TArtifactList>(
    [QueryKeys.artifacts, params],
    ({ pageParam }) =>
      dataService.listArtifacts({
        ...params,
        ...(typeof pageParam === 'string' && { cursor: pageParam }),
      }),
    { keepPreviousData: true, getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined },
  );

/**
 * What there is to know about an artifact that the person may not see. An answer only for people
 * who manage artifacts; for everybody else there is no such artifact.
 */
export const useManagedArtifactQuery = (id: string, enabled: boolean) =>
  useQuery<TArtifactView | null>(
    [QueryKeys.artifact, id, 'managed'],
    async () => {
      try {
        const view = await dataService.getArtifact(id);
        return view.version ? null : view;
      } catch (error) {
        if (isArtifactGone(error)) {
          return null;
        }
        throw error;
      }
    },
    { enabled, retry: false, cacheTime: 0 },
  );

/** What this artifact was copied from, if this person made the copy and may still see the source. */
export const useArtifactSourceQuery = (id: string) =>
  useQuery<TArtifactView['source'] | null>(
    [QueryKeys.artifact, id, 'source'],
    async () => (await dataService.getArtifact(id)).source ?? null,
    { retry: false, cacheTime: 0, refetchOnWindowFocus: false },
  );

/** The calls that the page of the newest version may make. */
export const useArtifactLiveQuery = (id: string) =>
  useQuery<TArtifactLive | null>(
    [QueryKeys.artifact, id, 'live'],
    async () => (await dataService.getArtifact(id)).version?.live ?? null,
    { retry: false, cacheTime: 0, refetchOnWindowFocus: false },
  );

/** Newest first. */
export const useArtifactVersionsQuery = (id: string, enabled: boolean) => {
  const client = useQueryClient();
  return useInfiniteQuery<TArtifactVersionList>(
    [QueryKeys.artifactVersions, id],
    ({ pageParam }) =>
      dataService.listArtifactVersions(id, {
        ...(typeof pageParam === 'number' && { before: pageParam }),
      }),
    {
      enabled,
      retry: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      getNextPageParam: ({ nextBefore }) => nextBefore ?? undefined,
      /** The artifact itself may be gone, which the panel says once it has asked. */
      onError: () => void client.invalidateQueries([QueryKeys.artifact, id]),
    },
  );
};

/** The text of a file, or `null` for one that is not text. The decoder drops a byte order mark. */
function decode(content: ArrayBuffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

/**
 * The text of one file of a version. A version never changes, so it is not asked for again while
 * it is shown, but it is each time it is opened, because access may have ended.
 */
export const useArtifactFileQuery = (
  id: string,
  version: number,
  path: string,
  enabled: boolean,
) => {
  const client = useQueryClient();
  return useQuery<TArtifactFileText>(
    [QueryKeys.artifactFile, id, version, path],
    async () => {
      const content = await dataService.getArtifactFile(id, version, path);
      const bytes = await content.arrayBuffer();
      const head = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
      const bom = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
      return { text: decode(bytes), bom };
    },
    {
      enabled,
      retry: false,
      cacheTime: 0,
      staleTime: Infinity,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      /** The artifact itself may be gone, which the panel says once it has asked. */
      onError: () => void client.invalidateQueries([QueryKeys.artifact, id]),
    },
  );
};
