import { useEffect, useMemo, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { atom, useAtom } from 'jotai';
import { MenuButton } from '@ariakit/react';
import { getFileType } from '@librechat/chat/components';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArchiveRestore, Ellipsis, Trash2 } from 'lucide-react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  EmptyState,
  DropdownPopup,
  FileIcon,
  disabledInkClasses,
} from '@librechat/client';
import type { TrashedFile, TrashPurgeFailure } from 'librechat-data-provider';
import useFileTrash from '~/hooks/Files/useFileTrash';
import { formatFileSize, cn } from '~/utils';
import { useLocalize } from '~/hooks';
import Confirm from './Table/Confirm';
import { displayName } from './name';
import Loading from './Loading';

/** A file whose deletion started stays listed past its deadline, until it is really gone. */
const isListed = (file: TrashedFile, now: number) =>
  file.deletion != null || Date.parse(file.purgeAfter) > now;

const disabledRow = `${disabledInkClasses} aria-disabled:cursor-not-allowed aria-disabled:opacity-50`;

export default function Trash() {
  const localize = useLocalize();
  const client = useQueryClient();
  const query = useInfiniteQuery(
    [QueryKeys.trashedFiles],
    ({ pageParam }) => dataService.getTrashedFiles(pageParam),
    {
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      /* Nothing announces the end of a deletion, so a running row is polled until it has one. */
      refetchInterval: (data) =>
        data?.pages.some((page) => page.files.some((file) => file.deletion === 'running'))
          ? 5000
          : false,
    },
  );
  const scroll = useRef<HTMLElement>(null);
  const restore = useFileTrash('restoreFile');
  const purge = useFileTrash('purgeFile');
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [target, setTarget] = useState<TrashedFile>();
  const visibility = useMemo(() => atom<string | undefined>(undefined), []);
  const [menu, setMenu] = useAtom(visibility);
  const busy = restore.isLoading || purge.isLoading;
  const blocked =
    isAxiosError<TrashPurgeFailure>(purge.error) &&
    purge.error.response?.data?.code === 'FILE_CLEANUP_BLOCKED';
  const [clock, setClock] = useState(Date.now);
  const now = Math.max(clock, query.dataUpdatedAt);
  const visible = useMemo(
    () =>
      query.data?.pages
        .flatMap((page) => page.files)
        .filter((file) => isListed(file, now))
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
  const total = query.data?.pages[0]?.total;
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  let setSize = count;
  if (total != null) {
    setSize = Math.max(total, count);
  } else if (hasNextPage) {
    setSize = -1;
  }
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError && (count === 0 || lastIndex >= count - 4)) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [hasNextPage, isFetching, isError, fetchNextPage, count, lastIndex]);
  const next = visible?.reduce(
    (deadline, file) =>
      file.deletion ? deadline : Math.min(deadline, Date.parse(file.purgeAfter)),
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
  const isEmpty = !visible.length && !hasNextPage;
  return (
    <>
      {/* Reserve the Files toolbar slot while Trash has rows so switching tabs stays aligned. */}
      {!isEmpty && <div aria-hidden="true" className="h-theme-button-sm mb-3 min-h-9 shrink-0" />}
      <section
        ref={scroll}
        id="my-files-trash-list"
        tabIndex={-1}
        aria-label={localize('com_files_trash')}
        className={cn(
          'border-border-light min-h-0 flex-1 overflow-y-auto rounded-md border',
          isEmpty && 'flex flex-col',
        )}
      >
        {(restore.isError || purge.isError || Boolean(restore.data?.failed.length)) && (
          <Alert variant="error">
            {localize(blocked ? 'com_files_delete_setup' : 'com_files_trash_change_error')}
          </Alert>
        )}
        {isEmpty && <EmptyState icon={Trash2} title={localize('com_files_trash_empty')} />}
        {!small && <div aria-hidden="true" style={{ height: rows[0]?.start ?? 0 }} />}
        {visible.length > 0 && (
          <ul>
            {(small ? visible.map((_, index) => ({ index })) : rows).map((row) => {
              const file = visible[row.index];
              const date = new Date(file.purgeAfter);
              const language = document.documentElement.lang || undefined;
              const fullDeadline = date.toLocaleString(language);
              const deadline = localize('com_files_purge_date', {
                date: date.toLocaleDateString(language, {
                  month: 'short',
                  day: 'numeric',
                }),
              });
              const running = file.deletion === 'running';
              const timestamp = file.deletion ? null : (
                <time dateTime={file.purgeAfter} title={fullDeadline}>
                  <span aria-hidden="true">{deadline}</span>
                  <span className="sr-only">
                    {localize('com_files_purge_date', { date: fullDeadline })}
                  </span>
                </time>
              );
              return (
                <li
                  key={file.file_id}
                  data-index={row.index}
                  aria-posinset={row.index + 1}
                  aria-setsize={setSize}
                  ref={virtualizer.measureElement}
                  className="flex items-center gap-2 px-2 py-2 sm:gap-3 sm:px-4"
                >
                  <span className="shrink-0 max-sm:[&_svg]:size-7">
                    <FileIcon fileType={getFileType(file.type || 'application/octet-stream')} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p dir="auto" className="truncate" title={file.filename}>
                      {file.filename}
                    </p>
                    {file.deletion ? (
                      <p className="text-text-secondary text-xs">
                        {localize(
                          running ? 'com_files_trash_deleting' : 'com_files_trash_delete_failed',
                        )}
                        <span className="sm:hidden"> · {formatFileSize(file.bytes)}</span>
                      </p>
                    ) : (
                      <p className="text-text-secondary text-xs sm:hidden">
                        {timestamp}
                        {' · '}
                        {formatFileSize(file.bytes)}
                      </p>
                    )}
                  </div>
                  <span className="hidden w-36 text-sm sm:block">{timestamp}</span>
                  <span className="hidden w-24 text-sm sm:block">{formatFileSize(file.bytes)}</span>
                  <DropdownPopup
                    menuId={'trash-actions-' + file.file_id}
                    isOpen={menu === file.file_id}
                    setIsOpen={(open) => setMenu(open ? file.file_id : undefined)}
                    mountByState
                    trigger={
                      <MenuButton
                        disabled={running}
                        render={<Button variant="row-action" size="icon-xs" />}
                        aria-label={localize('com_files_action_for', {
                          action: localize('com_files_actions'),
                          name: file.filename,
                        })}
                      >
                        <Ellipsis aria-hidden="true" className="size-4" />
                      </MenuButton>
                    }
                    items={[
                      {
                        icon: <ArchiveRestore aria-hidden="true" className="size-4" />,
                        label: localize('com_files_restore'),
                        disabled:
                          busy ||
                          running ||
                          (file.deletion != null && !file.restorable && !file.unverified),
                        className: disabledRow,
                        onClick: () => {
                          purge.reset();
                          restore.mutate([file.file_id]);
                        },
                      },
                      {
                        icon: <Trash2 aria-hidden="true" className="size-4" />,
                        label: localize('com_files_purge'),
                        disabled: busy || running,
                        hideOnClick: false,
                        className: `text-text-destructive ${disabledRow}`,
                        ref: menu === file.file_id ? trigger : undefined,
                        onClick: () => setTarget(file),
                      },
                    ]}
                  />
                </li>
              );
            })}
          </ul>
        )}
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
        {target && isListed(target, now) && (
          <Confirm
            permanent
            files={[target]}
            triggerRef={trigger}
            onClose={() => setTarget(undefined)}
            onConfirm={() => {
              setMenu(undefined);
              restore.reset();
              purge.mutate([target.file_id]);
            }}
          />
        )}
      </section>
    </>
  );
}
