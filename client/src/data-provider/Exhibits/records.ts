import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { TArtifactRecordChange, TArtifactRecords } from 'librechat-data-provider';

interface Page {
  artifactId: string;
  version: number;
  viewer: string;
}

/** Keep one snapshot per signed-in viewer and version. Nothing is retained after closing the page. */
export function useRecords({ artifactId, version, viewer }: Page, seconds: number) {
  const client = useQueryClient();
  const key = [QueryKeys.artifactRecords, viewer, artifactId, version];
  const query = useQuery<TArtifactRecords>(
    key,
    async ({ signal }) => {
      const previous = client.getQueryData<TArtifactRecords>(key);
      const next = await dataService.getArtifactRecords(
        artifactId,
        version,
        viewer,
        previous?.revision,
        signal,
      );
      return { ...next, rows: next.rows ?? previous?.rows ?? [] };
    },
    {
      cacheTime: 0,
      retry: false,
      networkMode: 'always',
      refetchOnMount: 'always',
      refetchInterval: seconds * 1000,
    },
  );
  const save = useMutation({
    mutationKey: [MutationKeys.changeArtifactRecord, viewer, artifactId, version],
    mutationFn: (change: TArtifactRecordChange) =>
      dataService.changeArtifactRecord(artifactId, version, viewer, change),
    retry: false,
    cacheTime: 0,
    networkMode: 'always',
    onSettled: () => client.invalidateQueries(key),
  });
  /** A new approval must get its own answer, even while another panel has this app open. */
  return { query, save, data: query.isFetchedAfterMount ? query.data : undefined };
}
