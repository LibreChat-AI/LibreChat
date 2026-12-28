import { useId } from 'react';
import { Controller } from 'react-hook-form';
import { EModelEndpoint } from 'librechat-data-provider';
import { Button, ControlCombobox, Label } from '@librechat/client';
import type { ScheduleForm } from './form';
import { useConversationsInfiniteQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function Destination({ f, portal = true }: { f: ScheduleForm; portal?: boolean }) {
  const localize = useLocalize();
  if (f.target.fixed) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_ui_schedule_target_locked')}</p>
    );
  }
  return f.target.selectable ? <Picker f={f} portal={portal} /> : null;
}

const endpoints = [EModelEndpoint.agents];

function Picker({ f, portal }: { f: ScheduleForm; portal: boolean }) {
  const id = useId();
  const localize = useLocalize();
  const chats = useConversationsInfiniteQuery({
    endpoints,
    projectId: f.target.projectId ?? 'unassigned',
  });
  const title = localize('com_ui_schedule_destination');
  const fresh = localize('com_ui_schedule_target_new');
  const items = [
    { label: fresh, value: '' },
    ...(chats.data?.pages.flatMap(({ conversations }) =>
      conversations.flatMap((chat) =>
        chat.agent_id === f.values.selectedAgentId &&
        chat.conversationId &&
        chat.expiredAt == null &&
        chat.retentionDeadline == null
          ? [{ label: chat.title || localize('com_ui_untitled'), value: chat.conversationId }]
          : [],
      ),
    ) ?? []),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label variant="field" htmlFor={id}>
        {title}
      </Label>
      <Controller
        name="targetConversationId"
        control={f.control}
        render={({ field }) => (
          <ControlCombobox
            selectedValue={field.value}
            displayValue={
              items.find(({ value }) => value === field.value)?.label ??
              localize('com_ui_schedule_target_unavailable_short')
            }
            selectPlaceholder={fresh}
            searchPlaceholder={localize('com_ui_schedule_destination')}
            setValue={field.onChange}
            items={items}
            ariaLabel={title}
            selectId={id}
            isCollapsed={false}
            showCarat={true}
            placement="bottom-start"
            portal={portal}
            matchTriggerWidth={true}
            variant="field"
          />
        )}
      />
      <p className="text-text-secondary text-xs">
        {localize(chats.isLoading ? 'com_ui_loading' : 'com_ui_schedule_target_hint')}
      </p>
      {chats.isError && (
        <p role="alert" className="text-text-secondary text-xs">
          {localize('com_ui_error')}{' '}
          <Button type="button" variant="link" size="sm" onClick={() => void chats.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </p>
      )}
      {!chats.isError && chats.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={chats.isFetchingNextPage}
          onClick={() => void chats.fetchNextPage()}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
    </div>
  );
}
