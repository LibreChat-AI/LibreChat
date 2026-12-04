import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Folder, Trash2 } from 'lucide-react';
import * as Toast from '@radix-ui/react-toast';
import { useQueryClient } from '@tanstack/react-query';
import { dataService, FileContext, QueryKeys } from 'librechat-data-provider';
import {
  Alert,
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogTitle,
  Radio,
  ToastViewport,
} from '@librechat/client';
import type { FileListSortBy, FileListSortOrder, TFile } from 'librechat-data-provider';
import type { OnTrashed } from '~/hooks/Files/useDeleteFilesFromTable';
import type { RestoreAttachments } from '~/hooks/Files/useDraftUndo';
import { DraftUndoContext } from '~/hooks/Files/useDraftUndo';
import { useFilesInfiniteQuery } from '~/data-provider';
import useFileTrash from '~/hooks/Files/useFileTrash';
import { useLocalize } from '~/hooks';
import { displayName } from './name';
import { DataTable } from './Table';
import Loading from './Loading';
import { cn } from '~/utils';
import Trash from './Trash';

const FILE_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 200;

export function MyFilesModal({
  open,
  onOpenChange,
  triggerRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const [trash, setTrash] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [source, setSource] = useState<string>();
  const [context, setContext] = useState<string>();
  const [sortBy, setSortBy] = useState<FileListSortBy>('updatedAt');
  const [sortOrder, setSortOrder] = useState<FileListSortOrder>('desc');
  const [offer, setOffer] = useState<{
    ids: string[];
    restore?: RestoreAttachments;
    retry: boolean;
  }>();
  const undo = useFileTrash('restoreFile');
  const capture = useContext(DraftUndoContext);

  useEffect(() => {
    if (searchInput === '') {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(searchInput), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const queryParams = useMemo(
    () => ({
      limit: FILE_PAGE_SIZE,
      sortBy,
      sortOrder,
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      ...(source ? { source } : {}),
      ...(context ? { context } : {}),
    }),
    [debouncedSearch, source, context, sortBy, sortOrder],
  );

  const query = useFilesInfiniteQuery(queryParams, { enabled: open });

  useEffect(() => {
    if (query.data) {
      setHasLoaded(true);
    }
  }, [query.data]);

  const files = useMemo<TFile[]>(() => {
    if (!query.data?.pages) return [];
    const seen = new Set<string>();
    const list: TFile[] = [];
    const unnamed = localize('com_files_unnamed');
    for (const page of query.data.pages) {
      for (const file of page.files) {
        if (seen.has(file.file_id)) continue;
        seen.add(file.file_id);
        list.push({
          ...file,
          filename: displayName(file, unnamed),
          context: file.context ?? FileContext.unknown,
        });
      }
    }
    return list;
  }, [query.data, localize]);

  const firstPage = query.data?.pages[0];
  const total = firstPage?.total;
  const facets = firstPage?.facets;

  const { fetchNextPage, refetch, isError: isQueryError } = query;

  const handleFetchNextPage = useCallback(() => {
    void fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage]);

  const handleRetry = useCallback(() => {
    const fetch = queryClient.getQueryState([QueryKeys.filesPage, queryParams])?.fetchMeta;
    if (isQueryError && fetch?.fetchMore?.direction === 'forward') {
      void fetchNextPage({ cancelRefetch: false });
    } else {
      void refetch();
    }
  }, [isQueryError, fetchNextPage, refetch, queryClient, queryParams]);

  const { reset: resetUndo } = undo;

  const onTrashed = useCallback<OnTrashed>(
    (ids, restore) => {
      resetUndo();
      setOffer({ ids, restore, retry: false });
    },
    [resetUndo],
  );

  const handleClearAllFilters = useCallback(() => {
    setSearchInput('');
    setDebouncedSearch('');
    setSource(undefined);
    setContext(undefined);
  }, []);

  const handleSortChange = useCallback(
    (nextSortBy: FileListSortBy, nextSortOrder: FileListSortOrder) => {
      setSortBy(nextSortBy);
      setSortOrder(nextSortOrder);
    },
    [],
  );

  async function restoreFiles() {
    if (!offer || undo.isLoading) return;
    let failed = offer.ids;
    try {
      const result = await undo.mutateAsync(offer.ids);
      failed = result.failed;
      offer.restore?.(result.changed);
      if (offer.retry && failed.length) {
        // A previous restore can have committed before its response was lost.
        const active = new Set((await dataService.getFiles()).map((file) => file.file_id));
        offer.restore?.(failed.filter((id) => active.has(id)));
        failed = failed.filter((id) => !active.has(id));
      }
    } catch {
      // Keep the original IDs when the restore request has no response.
    } finally {
      setOffer((current) => {
        if (current !== offer) return current;
        return failed.length ? { ...offer, ids: failed, retry: true } : undefined;
      });
    }
  }

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const captureReturnFocus = useCallback(
    (event: Event) => {
      const activeElement = document.activeElement;
      const canRestoreShortcutFocus =
        activeElement instanceof HTMLElement &&
        activeElement !== document.body &&
        activeElement.isConnected &&
        activeElement.closest('[inert]') == null &&
        activeElement.closest('[role="menu"]') == null;
      returnFocusRef.current = canRestoreShortcutFocus
        ? activeElement
        : (triggerRef?.current ?? null);
      const target = window.matchMedia('(max-width: 639px)').matches
        ? title.current
        : (title.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>('#files-filter') ??
          title.current);
      if (target) {
        event.preventDefault();
        target.focus();
      }
    },
    [triggerRef],
  );

  const viewOptions = useMemo(
    () => [
      {
        value: 'files',
        label: localize('com_files_tab_files'),
        icon: <Folder className="size-4" />,
      },
      {
        value: 'trash',
        label: localize('com_files_trash'),
        icon: <Trash2 className="size-4" />,
      },
    ],
    [localize],
  );

  const showTable = hasLoaded || Boolean(query.data || searchInput || source || context);

  // Move initial dialog focus from the fallback title onto the filter input once
  // the first page mounts on non-mobile viewports.
  useEffect(() => {
    if (!open || trash || !showTable) return;
    if (window.matchMedia('(max-width: 639px)').matches) return;
    if (document.activeElement !== title.current) return;
    title.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>('#files-filter')?.focus();
  }, [open, trash, showTable]);

  return (
    <OGDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setOffer(undefined);
          setTrash(false);
          setHasLoaded(false);
          setSearchInput('');
          setDebouncedSearch('');
          setSource(undefined);
          setContext(undefined);
          setSortBy('updatedAt');
          setSortOrder('desc');
          undo.reset();
        }
        onOpenChange(next);
      }}
      triggerRef={returnFocusRef}
    >
      <OGDialogContent
        title={localize('com_nav_my_files')}
        onOpenAutoFocus={captureReturnFocus}
        className="flex h-[84dvh] max-h-[84dvh] w-11/12 max-w-5xl flex-col overflow-hidden max-sm:px-3"
      >
        <OGDialogTitle className="sr-only" tabIndex={-1} ref={title}>
          {localize('com_nav_my_files')}
        </OGDialogTitle>
        <div className="flex min-h-0 flex-1 flex-col">
          <Radio
            options={viewOptions}
            value={trash ? 'trash' : 'files'}
            onChange={(value) => setTrash(value === 'trash')}
            aria-label={localize('com_nav_my_files')}
            className="mb-3 self-start"
          />
          {trash && (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* Reserve the Files toolbar slot across every Trash state. */}
              <div aria-hidden="true" className="h-theme-button-sm mb-3 min-h-9 shrink-0" />
              <Trash />
            </div>
          )}
          <div hidden={trash} className={cn('flex min-h-0 flex-1 flex-col', trash && 'hidden')}>
            {showTable && (
              <DataTable
                data={files}
                total={total}
                facets={facets}
                search={searchInput}
                activeSearch={debouncedSearch}
                onSearchChange={setSearchInput}
                source={source}
                context={context}
                onSourceChange={setSource}
                onContextChange={setContext}
                onClearAllFilters={handleClearAllFilters}
                sortBy={sortBy}
                sortOrder={sortOrder}
                onSortChange={handleSortChange}
                hasNextPage={Boolean(query.hasNextPage)}
                isLoading={query.isLoading}
                isFetching={query.isFetching}
                isFetchingNextPage={query.isFetchingNextPage}
                isError={query.isError}
                onFetchNextPage={handleFetchNextPage}
                onRetry={handleRetry}
                pagesLoaded={query.data?.pages.length ?? 0}
                onTrashed={onTrashed}
                capture={capture}
              />
            )}
            {!showTable && query.isError && (
              <Alert variant="error">
                {localize('com_files_load_error')}
                <Button variant="outline" onClick={handleRetry}>
                  {localize('com_ui_retry')}
                </Button>
              </Alert>
            )}
            {!showTable && !query.isError && <Loading />}
          </div>
        </div>
        <Toast.Provider>
          {offer && !offer.retry && (
            <Toast.Root
              key={offer.ids.join(':')}
              defaultOpen
              duration={10000}
              onOpenChange={(next) => {
                if (!next && !undo.isLoading) setOffer(undefined);
              }}
              className="bg-surface-primary border-border-light pointer-events-auto flex items-center gap-2 rounded-lg border p-2 shadow-lg"
            >
              <Toast.Description>
                {localize('com_files_trashed', { count: offer.ids.length })}
              </Toast.Description>
              <Toast.Action altText={localize('com_files_undo')} asChild>
                <Button
                  variant="outline"
                  disabled={undo.isLoading}
                  onClick={(event) => {
                    event.preventDefault();
                    void restoreFiles();
                  }}
                >
                  {localize('com_files_undo')}
                </Button>
              </Toast.Action>
            </Toast.Root>
          )}
          <ToastViewport className="absolute inset-x-2 top-auto bottom-2" />
        </Toast.Provider>
        {offer?.retry && (
          <Alert variant="error">
            {localize('com_files_trash_change_error')}
            <Button variant="outline" disabled={undo.isLoading} onClick={() => void restoreFiles()}>
              {localize('com_ui_retry')}
            </Button>
          </Alert>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}
