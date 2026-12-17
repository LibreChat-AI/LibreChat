import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TArtifactDetail, TPublishArtifact } from 'librechat-data-provider';

export const usePublishArtifactMutation = (id: string) => {
  const client = useQueryClient();
  return useMutation<TArtifactDetail, unknown, TPublishArtifact>(
    (payload) => dataService.publishArtifact(id, payload),
    {
      /** After a failure too: a conflict or a refusal means that what is cached is out of date. */
      onSettled: () => {
        void client.invalidateQueries([QueryKeys.artifactVersions, id]);
        void client.invalidateQueries([QueryKeys.artifact, id]);
        void client.invalidateQueries([QueryKeys.artifacts]);
      },
    },
  );
};
