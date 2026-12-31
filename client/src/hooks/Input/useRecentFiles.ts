import { DEFAULT_COMPOSER_RECENT_FILES } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { AttachExistingContext } from '~/hooks/Files/useAttachExisting';
import { useFileCatalogPreview, useGetRecentFiles, useGetStartupConfig } from '~/data-provider';
import useAttachExisting from '~/hooks/Files/useAttachExisting';
import { canRetryError } from '~/hooks/useLoadFailure';

const NO_FILES: TFile[] = [];

/** Recent uploads while idle, or the first matching catalog page while searching. */
export default function useRecentFiles(
  enabled: boolean,
  context: AttachExistingContext,
  search = '',
): {
  files: TFile[];
  loading: boolean;
  retry?: () => void;
  attach: (file: TFile) => void;
} {
  const { data: startupConfig } = useGetStartupConfig();
  const recentFileCount =
    startupConfig?.interface?.composerRecentFiles ?? DEFAULT_COMPOSER_RECENT_FILES;
  const query = search.trim().toLowerCase();
  const searching = query.length > 0;
  const recentQuery = useGetRecentFiles(recentFileCount, {
    enabled: enabled && !searching,
  });
  const preview = useFileCatalogPreview(query, enabled && searching);
  const active = searching ? preview : recentQuery;
  const attach = useAttachExisting(context);

  return {
    files: (searching ? preview.data?.files : recentQuery.data) ?? NO_FILES,
    attach,
    loading: enabled && active.isInitialLoading,
    retry:
      enabled && active.isError && canRetryError(active.error)
        ? () => void active.refetch({ cancelRefetch: false })
        : undefined,
  };
}
