import { useId, useMemo, useState } from 'react';
import { Library as LibraryIcon } from 'lucide-react';
import { Button, EmptyState, FilterInput, Spinner, useMediaQuery } from '@librechat/client';
import {
  Permissions,
  SystemRoles,
  PermissionTypes,
  LIBRARY_ARTIFACT_TYPES,
} from 'librechat-data-provider';
import type { LibraryScope, LibraryArtifactType } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useDebounce, useHasAccess, useLocalize, useAuthContext, useDocumentTitle } from '~/hooks';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import { usePublishedArtifacts } from '~/data-provider';
import { TYPE_LABELS } from './labels';
import Settings from './Settings';
import { cn } from '~/utils';
import Card from './Card';

const chip = (pressed: boolean) =>
  cn(
    'rounded-full border px-3 py-1 text-sm transition-colors motion-reduce:transition-none',
    'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none',
    pressed
      ? 'bg-surface-submit text-text-on-status border-transparent'
      : 'border-border-medium text-text-secondary hover:bg-surface-hover',
  );

/** `/artifacts`: the artifacts a person published, searchable and filtered by type. */
export default function Library() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const searchId = useId();
  const isSmallScreen = useMediaQuery('(max-width: 768px)');
  const [search, setSearch] = useState('');
  const [type, setType] = useState<LibraryArtifactType | undefined>();
  const [scope, setScope] = useState<LibraryScope>('mine');
  const debouncedSearch = useDebounce(search, 300);
  const canUse = useHasAccess({
    permissionType: PermissionTypes.ARTIFACT_LIBRARY,
    permission: Permissions.USE,
  });
  useDocumentTitle(localize('com_ui_library'));

  const params = useMemo(
    () => ({ search: debouncedSearch.trim() || undefined, type, scope }),
    [debouncedSearch, type, scope],
  );
  const list = usePublishedArtifacts(params, canUse);
  const items = list.data?.pages.flatMap((page) => page.artifacts) ?? [];
  const canListAll = list.data?.pages[0]?.canListAll === true;
  const filtered = Boolean(params.search || params.type);

  if (!canUse) {
    return null;
  }

  let results: ReactNode;
  if (list.isLoading) {
    results = (
      <div className="flex justify-center py-16" role="status">
        <Spinner className="size-6" aria-hidden="true" />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  } else if (list.isError) {
    results = (
      <div className="flex flex-col items-center gap-3 py-16" role="alert">
        <p className="text-text-secondary text-sm">{localize('com_ui_library_list_error')}</p>
        <Button variant="outline" onClick={() => list.refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  } else if (items.length === 0) {
    results = (
      <EmptyState
        icon={LibraryIcon}
        description={localize(filtered ? 'com_ui_library_no_match' : 'com_ui_library_empty')}
        className="mt-8"
      />
    );
  } else {
    results = (
      <>
        <ul className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {items.map((item) => (
            <li key={item.id} className="contents">
              <Card item={item} />
            </li>
          ))}
        </ul>
        {list.hasNextPage && (
          <div className="mt-6 flex justify-center">
            <Button
              variant="outline"
              onClick={() => list.fetchNextPage()}
              disabled={list.isFetchingNextPage}
              aria-busy={list.isFetchingNextPage}
            >
              {localize('com_ui_load_more')}
            </Button>
          </div>
        )}
      </>
    );
  }

  return (
    <div className="bg-presentation flex h-full w-full overflow-hidden">
      <main className="flex h-full w-full flex-col overflow-y-auto">
        <div className="container mx-auto max-w-5xl px-4 pb-10">
          {isSmallScreen && (
            <div className="pt-3">
              <OpenSidebar />
            </div>
          )}
          <div className="mt-8 mb-6 flex items-start justify-between gap-4 md:mt-12">
            <div className="min-w-0 flex-1">
              <h1 className="text-text-primary mb-2 text-3xl font-bold tracking-tight">
                {localize('com_ui_library')}
              </h1>
              <p className="text-text-secondary">{localize('com_ui_library_subtitle')}</p>
            </div>
            {user?.role === SystemRoles.ADMIN && (
              <div className="shrink-0">
                <Settings />
              </div>
            )}
          </div>

          <div className="flex flex-col gap-3 pb-4">
            <div role="search">
              <FilterInput
                inputId={searchId}
                label={localize('com_ui_library_search')}
                surface="presentation"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                autoComplete="off"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="flex flex-wrap gap-2"
                role="group"
                aria-label={localize('com_ui_library_types')}
              >
                <button
                  type="button"
                  aria-pressed={type == null}
                  onClick={() => setType(undefined)}
                  className={chip(type == null)}
                >
                  {localize('com_ui_library_all_types')}
                </button>
                {LIBRARY_ARTIFACT_TYPES.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={type === value}
                    onClick={() => setType(value)}
                    className={chip(type === value)}
                  >
                    {localize(TYPE_LABELS[value])}
                  </button>
                ))}
              </div>
              {canListAll && (
                <div
                  className="ms-auto flex gap-2"
                  role="group"
                  aria-label={localize('com_ui_library_scope')}
                >
                  {(['mine', 'all'] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={scope === value}
                      onClick={() => setScope(value)}
                      className={chip(scope === value)}
                    >
                      {localize(value === 'mine' ? 'com_ui_library_mine' : 'com_ui_library_all')}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {results}
        </div>
      </main>
    </div>
  );
}
