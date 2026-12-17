import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  TArtifactDetail,
  TArtifactReport,
  TPublishArtifact,
  ArtifactVersionEvent,
} from 'librechat-data-provider';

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
