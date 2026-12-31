import { useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Chip, ErrorCard, InfoHoverCard, labelVariants } from '@librechat/client';
import { dataService, MutationKeys, PrincipalType, QueryKeys } from 'librechat-data-provider';
import type { SlackWorkspace, SlackBotManager } from 'librechat-data-provider';
import PeoplePickerSearchItem from '~/components/Sharing/PeoplePicker/PeoplePickerSearchItem';
import { SearchPicker } from '~/components/Sharing/PeoplePicker/SearchPicker';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import Loading from '../Loading';

/** Initials for a person token, the way the people picker labels someone without a photo. */
function initials(manager: SlackBotManager): string {
  const source = manager.name || manager.email || '';
  return source
    .trim()
    .split(/[\s@.]+/)
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toUpperCase();
}

/**
 * Who may assign agents through this workspace's bot: one people control with a token per
 * manager. Each add or removal saves at once against the revision it was read at.
 */
export default function Access({
  workspace,
  principalKey,
  disabled,
}: {
  workspace: SlackWorkspace;
  principalKey: string;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const notify = useNotify();
  const inputRef = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState('');
  const key = [QueryKeys.slackWorkspaces, principalKey, 'managers', workspace.workspaceId] as const;
  const current = useQuery(key, () => dataService.getSlackBotManagers(workspace.workspaceId), {
    retry: false,
    refetchOnWindowFocus: false,
  });
  const currentFailure = useQueryFailure(current, `${principalKey}:${workspace.workspaceId}`, key);
  const query = input.trim();
  const search = useQuery(
    [QueryKeys.slackWorkspaces, principalKey, 'managerSearch', workspace.workspaceId, query],
    () => dataService.searchSlackBotManagers(workspace.workspaceId, query),
    { enabled: query.length >= 2, retry: false, cacheTime: 0, refetchOnWindowFocus: false },
  );
  const searchFailure = useQueryFailure(
    search,
    `${principalKey}:${workspace.workspaceId}:${query}`,
  );
  const save = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'managers', workspace.workspaceId],
    mutationFn: (managers: SlackBotManager[]) => {
      if (!current.data) throw new Error('Bot access unavailable');
      return dataService.setSlackBotManagers(
        workspace.workspaceId,
        current.data.revision,
        managers.map((manager) => manager.id),
      );
    },
    onSuccess: (result, managers) => {
      client.setQueryData(key, { ...current.data, revision: result.revision, managers });
      notify.success('com_ui_slack_bot_managers_saved');
      /* Access shares the workspace's revision, so Disconnect must read it again. */
      return client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]);
    },
    /* A conflict means someone else changed the list: read it again before the next change. */
    onError: () => {
      notify.error('com_ui_slack_bot_managers_error');
      void current.refetch();
    },
  });
  const managers = current.data?.managers ?? [];
  const full = current.data ? managers.length >= current.data.maxManagers : true;
  /* A failed read keeps the last list on screen but not editable: its revision may be stale. */
  const locked = disabled || save.isLoading || current.isFetching || currentFailure != null;
  const selected = new Set(managers.map((manager) => manager.id));

  return (
    <section aria-labelledby={`${id}-access`} className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <h3 id={`${id}-access`} className={labelVariants({ variant: 'section' })}>
          {localize('com_ui_slack_bot_access')}
        </h3>
        <InfoHoverCard text={localize('com_ui_slack_bot_managers_hint')} />
      </div>
      {current.isLoading && !currentFailure && <Loading />}
      {currentFailure && (
        <ErrorCard
          message={localize('com_ui_slack_bot_managers_load_error')}
          manualRetryFailed={currentFailure.manualRetryFailed}
          action={retryAction(currentFailure, localize('com_ui_retry'))}
        />
      )}
      {current.data && (
        <div className="border-border-control flex flex-wrap items-center gap-1 rounded-lg border bg-transparent p-1">
          {managers.map((manager) => (
            <Chip
              key={manager.id}
              tone="surface"
              shape="theme"
              leading={
                <span aria-hidden="true" className="text-text-secondary text-3xs">
                  {initials(manager)}
                </span>
              }
              removeLabel={localize('com_ui_slack_bot_managers_remove', {
                0: manager.name || manager.email,
              })}
              onRemove={
                locked
                  ? undefined
                  : () => save.mutate(managers.filter((person) => person.id !== manager.id))
              }
            >
              {manager.name || manager.email}
            </Chip>
          ))}
          {!full && !currentFailure && (
            <div className="min-w-40 flex-1">
              <SearchPicker
                inputRef={inputRef}
                label={localize('com_ui_slack_bot_managers_search')}
                labelClassName="sr-only"
                placeholder={localize('com_ui_slack_add_people')}
                fieldClassName="mb-0 h-8"
                inputClassName="h-8 border-0 bg-transparent shadow-none focus-visible:ring-0"
                options={(search.data ?? [])
                  .filter((manager) => !selected.has(manager.id))
                  .map((manager) => ({ ...manager, key: manager.id, value: manager.id }))}
                renderOptions={(manager) => (
                  <PeoplePickerSearchItem principal={{ ...manager, type: PrincipalType.USER }} />
                )}
                query={input}
                onQueryChange={setInput}
                onPick={(manager) => {
                  if (!locked) save.mutate([...managers, manager]);
                }}
                isLoading={search.isFetching}
                minQueryLengthForNoResults={searchFailure ? Infinity : 2}
              />
            </div>
          )}
        </div>
      )}
      {current.data && full && (
        <p className="text-text-secondary text-xs">
          {localize('com_ui_slack_bot_managers_limit', { 0: current.data.maxManagers })}
        </p>
      )}
      {searchFailure && (
        <ErrorCard
          message={localize('com_ui_slack_bot_managers_search_error')}
          manualRetryFailed={searchFailure.manualRetryFailed}
          action={retryAction(searchFailure, localize('com_ui_retry'))}
        />
      )}
    </section>
  );
}
