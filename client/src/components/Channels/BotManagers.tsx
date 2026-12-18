import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, PrincipalType, QueryKeys } from 'librechat-data-provider';
import {
  Alert,
  Button,
  InfoHoverCard,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  OGDialogDescription,
  OGDialogFooter,
  OGDialogClose,
  Spinner,
} from '@librechat/client';
import type { SlackWorkspace, SlackBotManager } from 'librechat-data-provider';
import PeoplePickerSearchItem from '~/components/Sharing/PeoplePicker/PeoplePickerSearchItem';
import { SearchPicker } from '~/components/Sharing/PeoplePicker/SearchPicker';
import PrincipalAvatar from '~/components/Sharing/PrincipalAvatar';
import { ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';
import Loading from './Loading';

function ManagerSearch({
  workspaceId,
  principalKey,
  managers,
  onAdd,
}: {
  workspaceId: string;
  principalKey: string;
  managers: SlackBotManager[];
  onAdd: (manager: SlackBotManager) => void;
}) {
  const localize = useLocalize();
  const [input, setInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const query = input.trim();
  const search = useQuery(
    [QueryKeys.slackWorkspaces, principalKey, 'managerSearch', workspaceId, query],
    () => dataService.searchSlackBotManagers(workspaceId, query),
    { enabled: query.length >= 2, retry: false, cacheTime: 0, refetchOnWindowFocus: false },
  );
  const selected = new Set(managers.map((manager) => manager.id));
  return (
    <div className="space-y-2">
      <SearchPicker
        inputRef={inputRef}
        label={localize('com_ui_slack_bot_managers_search')}
        placeholder={localize('com_ui_slack_bot_managers_search')}
        options={(search.data ?? [])
          .filter((manager) => !selected.has(manager.id))
          .map((manager) => ({ ...manager, key: manager.id, value: manager.id }))}
        renderOptions={(manager) => (
          <PeoplePickerSearchItem principal={{ ...manager, type: PrincipalType.USER }} />
        )}
        query={input}
        onQueryChange={setInput}
        onPick={onAdd}
        isLoading={search.isFetching}
        minQueryLengthForNoResults={search.isError ? Infinity : 2}
      />
      {search.isError && (
        <ErrorCard
          message={localize('com_ui_slack_bot_managers_search_error')}
          action={{
            label: localize('com_ui_retry'),
            disabled: search.isFetching,
            onClick: () => {
              void search.refetch();
              inputRef.current?.focus();
            },
          }}
        />
      )}
    </div>
  );
}

/** Installation admins grant management; managers never receive credentials or sharing authority. */
export default function BotManagers({
  workspace,
  principalKey,
  disabled,
}: {
  workspace: SlackWorkspace;
  principalKey: string;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [managers, setManagers] = useState<SlackBotManager[]>([]);
  const query = useQuery(
    [QueryKeys.slackWorkspaces, principalKey, 'managers', workspace.workspaceId],
    () => dataService.getSlackBotManagers(workspace.workspaceId),
    {
      enabled: open,
      retry: false,
      cacheTime: 0,
      refetchOnWindowFocus: false,
      onSuccess: (data) => setManagers(data.managers),
    },
  );
  const mutation = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'managers', workspace.workspaceId],
    mutationFn: () => {
      if (!open || !query.isSuccess || !query.data) throw new Error('Bot management unavailable');
      return dataService.setSlackBotManagers(
        workspace.workspaceId,
        query.data.revision,
        managers.map((manager) => manager.id),
      );
    },
    onSuccess: async () => {
      await client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]);
      setOpen(false);
    },
  });
  const ids = managers.map((manager) => manager.id).sort();
  const initialIds = query.data?.managers.map((manager) => manager.id).sort();
  const changed = JSON.stringify(ids) !== JSON.stringify(initialIds);
  const tooMany = Boolean(query.data && managers.length > query.data.maxManagers);
  return (
    <>
      <div className="flex items-center gap-3">
        <h3 className="text-text-primary min-w-0 flex-1 text-sm font-medium">
          {localize('com_ui_slack_bot_access')}
        </h3>
        <Button
          ref={trigger}
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          aria-label={localize('com_ui_slack_manage_access_named', {
            0: `${workspace.teamName} (${workspace.workspaceId})`,
          })}
          onClick={() => {
            mutation.reset();
            setOpen(true);
          }}
        >
          {localize('com_ui_manage')}
        </Button>
      </div>
      <OGDialog
        open={open}
        onOpenChange={(value) => {
          if (!mutation.isLoading) setOpen(value);
        }}
      >
        <OGDialogContent
          ref={contentRef}
          tabIndex={-1}
          focusOutline="hidden"
          showCloseButton={false}
          className="w-11/12 max-w-lg"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <OGDialogHeader className="text-start break-words">
            <div className="flex items-center gap-1.5">
              <OGDialogTitle>{localize('com_ui_slack_bot_managers')}</OGDialogTitle>
              <InfoHoverCard text={localize('com_ui_slack_bot_managers_hint')} />
            </div>
            <OGDialogDescription>{workspace.teamName}</OGDialogDescription>
          </OGDialogHeader>
          <div className="space-y-4 py-2 text-sm">
            {query.isFetching && <Loading />}
            {(query.isError || mutation.isError) && (
              <ErrorCard
                message={localize('com_ui_slack_bot_managers_error')}
                action={{
                  label: localize('com_ui_slack_bot_managers_reload'),
                  disabled: query.isFetching || mutation.isLoading,
                  onClick: () => {
                    mutation.reset();
                    void query.refetch();
                  },
                }}
              />
            )}
            {query.isSuccess && !query.isFetching && (
              <>
                {!mutation.isLoading && (
                  <ManagerSearch
                    workspaceId={workspace.workspaceId}
                    principalKey={principalKey}
                    managers={managers}
                    onAdd={(manager) =>
                      setManagers((current) =>
                        current.some((person) => person.id === manager.id)
                          ? current
                          : [...current, manager],
                      )
                    }
                  />
                )}
                {managers.length > 0 && (
                  <ul className="flex flex-col gap-3">
                    {managers.map((manager) => (
                      <li key={manager.id} className="flex items-center justify-between gap-3 py-1">
                        <div className="flex min-w-0 items-center gap-3">
                          <PrincipalAvatar
                            principal={{ ...manager, type: PrincipalType.USER }}
                            size="sm"
                          />
                          <div className="min-w-0">
                            <p className="truncate font-medium">{manager.name || manager.email}</p>
                            {manager.name && (
                              <p className="text-text-secondary truncate text-xs">
                                {manager.email}
                              </p>
                            )}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="section-action"
                          size="compact"
                          disabled={mutation.isLoading}
                          aria-label={localize('com_ui_slack_bot_managers_remove', {
                            0: manager.name || manager.email,
                          })}
                          onClick={() =>
                            setManagers((current) =>
                              current.filter((person) => person.id !== manager.id),
                            )
                          }
                        >
                          {localize('com_ui_remove')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {tooMany && (
                  <Alert variant="warning">
                    {localize('com_ui_slack_bot_managers_limit', { 0: query.data.maxManagers })}
                  </Alert>
                )}
              </>
            )}
          </div>
          <OGDialogFooter>
            <OGDialogClose asChild>
              <Button variant="outline" disabled={mutation.isLoading}>
                {localize('com_ui_cancel')}
              </Button>
            </OGDialogClose>
            <Button
              type="button"
              variant="submit"
              disabled={
                disabled ||
                !query.isSuccess ||
                query.isFetching ||
                mutation.isLoading ||
                mutation.isError ||
                !changed ||
                tooMany
              }
              aria-busy={mutation.isLoading}
              onClick={() => mutation.mutate()}
            >
              {mutation.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize('com_ui_save')}
            </Button>
          </OGDialogFooter>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}
