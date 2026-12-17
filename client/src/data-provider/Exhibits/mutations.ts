import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TArtifactDetail, TArtifactReport, TPublishArtifact } from 'librechat-data-provider';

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

/** For the agent of this person, which cannot look by itself. The panel does not depend on it. */
export const useReportArtifactMutation = (id: string, version: number) =>
  useMutation<void, unknown, TArtifactReport>(
    (report) => dataService.reportArtifact(id, version, report),
    { retry: false },
  );
