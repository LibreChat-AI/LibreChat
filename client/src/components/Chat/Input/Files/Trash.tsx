import { useEffect, useMemo, useRef, useState } from 'react';
import { ArchiveRestore, Trash2 } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, EmptyState, TooltipAnchor } from '@librechat/client';
import type { TrashedFile } from 'librechat-data-provider';
import useFileTrash from '~/hooks/Files/useFileTrash';
import { useLocalize } from '~/hooks';
import Confirm from './Table/Confirm';
import { displayName } from './name';
import Loading from './Loading';

export default function Trash() {
  const localize = useLocalize();
  const client = useQueryClient();
  const query = useInfiniteQuery(
    [QueryKeys.trashedFiles],
    ({ pageParam }) => dataService.getTrashedFiles(pageParam),
    {
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    },
  );
  const scroll = useRef<HTMLElement>(null);
  const restore = useFileTrash('restoreFile');
  const purge = useFileTrash('purgeFile');
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [target, setTarget] = useState<TrashedFile>();
  const busy = restore.isLoading || purge.isLoading;
  const [clock, setClock] = useState(Date.now);
  const now = Math.max(clock, query.dataUpdatedAt);
  const visible = useMemo(
    () =>
      query.data?.pages
        .flatMap((page) => page.files)
        .filter((file) => Date.parse(file.purgeAfter) > now)
        .map((file) => ({ ...file, filename: displayName(file, localize('com_files_unnamed')) })),
    [query.data, now, localize],
  );
  const virtualizer = useVirtualizer({
    count: visible?.length ?? 0,
    estimateSize: () => 64,
    getScrollElement: () => scroll.current,
    getItemKey: (index) => visible?.[index]?.file_id ?? index,
    overscan: 6,
    initialRect: { width: 640, height: 480 },
  });
  const rows = virtualizer.getVirtualItems();
  const small = (visible?.length ?? 0) <= 8;
  const lastIndex = small ? (visible?.length ?? 0) - 1 : (rows[rows.length - 1]?.index ?? -1);
  const count = visible?.length ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError && (count === 0 || lastIndex >= count - 4)) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [hasNextPage, isFetching, isError, fetchNextPage, count, lastIndex]);
  const next = visible?.reduce(
    (deadline, file) => Math.min(deadline, Date.parse(file.purgeAfter)),
    Infinity,
  );
  useEffect(() => {
    if (next == null || !Number.isFinite(next)) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(1, Math.min(next - Date.now(), 2147483647)),
    );
    return () => window.clearTimeout(timer);
  }, [next, clock]);
  if (!visible) {
    if (query.isError)
      return (
        <Alert variant="error">
          {localize('com_files_load_error')}{' '}
          <Button variant="outline" onClick={() => void query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      );
    return <Loading />;
  }
  return (
    <section
      ref={scroll}
      id="my-files-trash-list"
      tabIndex={-1}
      aria-label={localize('com_files_trash')}
      className="min-h-0 overflow-y-auto"
    >
      {(restore.isError || purge.isError || Boolean(restore.data?.failed.length)) && (
        <Alert variant="error">{localize('com_files_trash_change_error')}</Alert>
      )}
      {!visible.length && !hasNextPage && (
        <EmptyState icon={Trash2} title={localize('com_files_trash_empty')} />
      )}
      {!small && <div aria-hidden="true" style={{ height: rows[0]?.start ?? 0 }} />}
      <ul>
        {(small ? visible.map((_, index) => ({ index })) : rows).map((row) => {
          const file = visible[row.index];
          return (
            <li
              key={file.file_id}
              data-index={row.index}
              ref={virtualizer.measureElement}
              className="flex flex-wrap items-center gap-2 py-2"
            >
              <div className="min-w-0 grow basis-40">
                <p className="truncate" title={file.filename}>
                  {file.filename}
                </p>
                <p className="text-text-secondary text-sm">
                  {localize('com_files_purge_date', {
                    date: new Date(file.purgeAfter).toLocaleString(
                      document.documentElement.lang || undefined,
                      { dateStyle: 'medium', timeStyle: 'short' },
                    ),
                  })}
                </p>
              </div>
              <TooltipAnchor
                description={localize('com_files_restore')}
                render={
                  <Button
                    variant="row-action"
                    size="icon-sm"
                    aria-label={localize('com_files_action_for', {
                      action: localize('com_files_restore'),
                      name: file.filename,
                    })}
                    disabled={busy}
                    onClick={() => restore.mutate([file.file_id])}
                  >
                    <ArchiveRestore className="size-4" />
                  </Button>
                }
              />
              <TooltipAnchor
                description={localize('com_files_purge')}
                render={
                  <Button
                    variant="row-action"
                    size="icon-sm"
                    aria-label={localize('com_files_action_for', {
                      action: localize('com_files_purge'),
                      name: file.filename,
                    })}
                    disabled={busy}
                    onClick={(event) => {
                      trigger.current = event.currentTarget;
                      setTarget(file);
                    }}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                }
              />
            </li>
          );
        })}
      </ul>
      {!small && rows.length > 0 && (
        <div
          aria-hidden="true"
          style={{ height: virtualizer.getTotalSize() - rows[rows.length - 1].end }}
        />
      )}
      <span role="status" aria-live="polite" className="sr-only">
        {(query.data?.pages.length ?? 0) > 1 && localize('com_files_trash_loaded', { count })}
      </span>
      {isError && <Alert variant="error">{localize('com_files_load_error')}</Alert>}
      {(hasNextPage || isError) && (
        <Button
          variant="outline"
          size="sm"
          disabled={isFetching}
          onClick={() => {
            const fetch = client.getQueryState([QueryKeys.trashedFiles])?.fetchMeta;
            if (isError && fetch?.fetchMore?.direction !== 'forward') {
              void query.refetch();
            } else {
              void fetchNextPage({ cancelRefetch: false });
            }
          }}
        >
          {localize(isError ? 'com_ui_retry' : 'com_ui_load_more')}
        </Button>
      )}
      {target && Date.parse(target.purgeAfter) > now && (
        <Confirm
          permanent
          files={[target]}
          triggerRef={trigger}
          onClose={() => setTarget(undefined)}
          onConfirm={() => purge.mutate([target.file_id])}
        />
      )}
    </section>
  );
}
