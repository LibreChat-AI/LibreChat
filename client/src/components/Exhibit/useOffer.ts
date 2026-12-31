import { useCallback } from 'react';
import { useRecoilCallback } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import type { TArtifactAddress } from 'librechat-data-provider';
import type { LibraryArtifact } from '@librechat/chat/react';
import type { RecoilValue } from 'recoil';
import { artifactsUndocked } from '~/components/Artifacts/state';
import { ARTIFACTS_SHEET_MAX_WIDTH } from '~/utils/breakpoints';
import { reviewOpenAtom } from '~/components/Chat/Work/state';
import useScaledMaxWidth from '~/hooks/useScaledMaxWidth';
import { offerExhibitAtom } from './state';
import store from '~/store';

/** Whether the place of the panel is free for an artifact that nobody has asked for. */
export function useIsPanelFree(): () => boolean {
  /** There the panel covers the chat, so it opens only when asked for. */
  const isSheet = useScaledMaxWidth(ARTIFACTS_SHEET_MAX_WIDTH);
  const isUndocked = useAtomValue(artifactsUndocked);
  const jotaiStore = useStore();
  /** A snapshot read: whoever asks need not follow the artifacts of other messages. */
  return useRecoilCallback(
    ({ snapshot }) =>
      () => {
        const read = <T>(state: RecoilValue<T>) => snapshot.getLoadable(state).valueMaybe();
        const isTaken =
          !isUndocked &&
          read(store.artifactsVisibility) === true &&
          read(store.currentArtifactId) != null;
        return !isSheet && !isTaken && !jotaiStore.get(reviewOpenAtom);
      },
    [isSheet, isUndocked, jotaiStore],
  );
}

/** Hands a version that a run has published to the panel, which shows it if the reader may expect it. */
export default function useOffer(): (artifact: LibraryArtifact) => void {
  const take = useSetAtom(offerExhibitAtom);
  const client = useQueryClient();
  const isFree = useIsPanelFree();
  return useCallback(
    (artifact) => {
      const { artifactId } = artifact;
      const newestAt = (version: number) =>
        client.getQueryData<TArtifactAddress>([QueryKeys.artifactView, artifactId, version])
          ?.artifact.currentVersion;
      take(artifact, isFree(), newestAt);
      /** For a panel that stays at the version the reader has chosen. */
      void client.invalidateQueries([QueryKeys.artifact, artifactId]);
    },
    [take, client, isFree],
  );
}
