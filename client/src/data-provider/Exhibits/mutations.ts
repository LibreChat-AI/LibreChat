import { useCallback } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, MutationKeys, PermissionBits, dataService } from 'librechat-data-provider';
import type {
  TArtifact,
  TArtifactView,
  TArtifactDetail,
  TCopyArtifact,
  TArtifactReport,
  TArtifactMarkup,
  TSavedArtifactMarkup,
  TUpdateArtifact,
  TArtifactLink,
  TPublishArtifact,
  TSaveArtifactLink,
  TArtifactLinkState,
  ArtifactVersionEvent,
} from 'librechat-data-provider';
import { triggerDownload } from '~/utils/downloadFile';
import { tellArtifact } from './queries';
import { artifactError } from './errors';

/**
 * After the sharing of an artifact changed: who may see it, and what the caller may do with it,
 * live in the artifact's own answers, which the permission routes do not refresh.
 */
export const useRefreshSharedArtifact = (id: string): (() => void) => {
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries([QueryKeys.artifact, id]);
    void client.invalidateQueries([QueryKeys.artifacts]);
  }, [client, id]);
};

/** Makes, changes or replaces the public link. A conflict brings the link as it is now. */
export const useSaveArtifactLinkMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<TArtifactLink, unknown, TSaveArtifactLink>(
    (payload) => dataService.saveArtifactLink(id, payload),
    {
      onSuccess: (link) => {
        client.setQueryData<TArtifactLinkState>([QueryKeys.artifactLink, id], (state) => ({
          ...state,
          link,
        }));
        /** The library marks the ones that have a link. */
        void client.invalidateQueries([QueryKeys.artifacts]);
      },
      onError: () => void client.invalidateQueries([QueryKeys.artifactLink, id]),
    },
  );
};

export const useWithdrawArtifactLinkMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<{ withdrawn: boolean }, unknown, void>(
    () => dataService.withdrawArtifactLink(id),
    {
      onSuccess: () => {
        client.setQueryData<TArtifactLinkState>([QueryKeys.artifactLink, id], (state) => ({
          ...state,
          link: null,
        }));
        void client.invalidateQueries([QueryKeys.artifacts]);
      },
      onError: () => void client.invalidateQueries([QueryKeys.artifactLink, id]),
    },
  );
};

/** Saves where a person marked a version, for the message that they put it in. */
export const useSaveArtifactMarkupMutation = (id: string) =>
  useMutation<TSavedArtifactMarkup, unknown, { version: number; markup: TArtifactMarkup }>(
    ({ version, markup }) => dataService.saveArtifactMarkup(id, version, markup),
  );

export const usePublishArtifactMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<TArtifactDetail, unknown, TPublishArtifact, number>(
    (payload) => dataService.publishArtifact(id, payload),
    {
      mutationKey: [MutationKeys.publishArtifact, id],
      onMutate: () => Date.now(),
      /** A refusal says what is left of the access, also if asking about it again fails. */
      onError: (error, _payload, askedAt = 0) => {
        /** A status without a code can come from a proxy, so asking again decides that one. */
        const code = artifactError(error)?.code;
        if (code === 'forbidden') {
          tellArtifact(
            client,
            id,
            askedAt,
            (known) => known && { ...known, permissions: known.permissions & ~PermissionBits.EDIT },
          );
        } else if (code === 'not_found') {
          tellArtifact(client, id, askedAt, () => null);
        }
      },
      /** After a failure too: a conflict or a refusal means that what is cached is out of date. */
      onSettled: () => {
        void client.invalidateQueries([QueryKeys.artifactVersions, id]);
        void client.invalidateQueries([QueryKeys.artifact, id]);
        void client.invalidateQueries([QueryKeys.artifacts]);
      },
    },
  );
};

/** Makes an artifact of the person's own from one version of this one. */
export const useCopyArtifactMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<TArtifactDetail, unknown, TCopyArtifact>(
    (payload) => dataService.copyArtifact(id, payload),
    { onSettled: () => void client.invalidateQueries([QueryKeys.artifacts]) },
  );
};

/** Title and description. The answer is the artifact as it is now. */
export const useUpdateArtifactMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<TArtifact, unknown, TUpdateArtifact>(
    (payload) => dataService.updateArtifact(id, payload),
    {
      onSuccess: (artifact) =>
        client.setQueryData<TArtifact | null>([QueryKeys.artifact, id], artifact),
      /** After a failure too: a conflict or a refusal means that what is cached is out of date. */
      onSettled: () => void client.invalidateQueries([QueryKeys.artifacts]),
    },
  );
};

export const useArchiveArtifactMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<TArtifact, unknown, boolean>(
    (archived) => dataService.archiveArtifact(id, archived),
    {
      onSettled: () => {
        void client.invalidateQueries([QueryKeys.artifact, id]);
        void client.invalidateQueries([QueryKeys.artifacts]);
      },
    },
  );
};

export const useDeleteArtifactMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<void, unknown, void>(() => dataService.deleteArtifact(id), {
    onSuccess: () => {
      client.setQueryData<TArtifact | null>([QueryKeys.artifact, id], null);
      client.setQueryData<TArtifactView | null>([QueryKeys.artifact, id, 'managed'], null);
    },
    onSettled: () => void client.invalidateQueries([QueryKeys.artifacts]),
  });
};

/** The last report about each version that is on its way. Outlives a panel that is closed. */
const underway = new Map<string, Promise<void>>();

/** The server keeps the report that arrives last, so a later one waits for the one before it. */
function reportInOrder(id: string, version: number, report: TArtifactReport): Promise<void> {
  const key = `${id}:${version}`;
  const send = () => dataService.reportArtifact(id, version, report);
  const before = underway.get(key);
  const sent = (before ? before.then(send, send) : send()).finally(() => {
    if (underway.get(key) === sent) {
      underway.delete(key);
    }
  });
  underway.set(key, sent);
  return sent;
}

/**
 * Saves one file of a version to the person's computer. Asked for with their session, so that the
 * server checks their access. The type keeps the browser from ever opening it as a page here.
 */
export const useSaveArtifactFileMutation = (id: string, version: number) => {
  const client = useQueryClient();
  return useMutation<void, unknown, { path: string; text?: string }>(
    async ({ path, text }) => {
      const content = text ?? (await dataService.getArtifactFile(id, version, path));
      const file = new Blob([content], { type: 'application/octet-stream' });
      triggerDownload(URL.createObjectURL(file), path.slice(path.lastIndexOf('/') + 1));
    },
    {
      retry: false,
      /** The artifact itself may be gone, which the panel says once it has asked. */
      onError: () => void client.invalidateQueries([QueryKeys.artifact, id]),
    },
  );
};

/** For the agent of this person, which cannot look by itself. The panel does not depend on it. */
export const useReportArtifactMutation = (id: string, version: number) =>
  useMutation<void, unknown, TArtifactReport>((report) => reportInOrder(id, version, report), {
    retry: false,
  });

/** Tells a run that waits for a report that it need not. If this fails, the run stops by itself. */
export const useDeclineArtifactMutation = () =>
  useMutation<void, unknown, ArtifactVersionEvent>(
    ({ artifactId, version, ask }) =>
      dataService.reportArtifact(artifactId, version, { renderId: ask, declined: true }),
    { retry: false },
  );
