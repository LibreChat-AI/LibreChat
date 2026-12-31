import { useId } from 'react';
import { Controller } from 'react-hook-form';
import { EModelEndpoint } from 'librechat-data-provider';
import { Button, ControlCombobox, ErrorCard, Label } from '@librechat/client';
import type { ScheduleForm } from './form';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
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
  const projectId = f.target.projectId ?? 'unassigned';
  const chats = useConversationsInfiniteQuery({
    endpoints,
    projectId,
  });
  const failure = useQueryFailure(chats, `${projectId}:${f.values.selectedAgentId}`);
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
        {localize(chats.isLoading && !failure ? 'com_ui_loading' : 'com_ui_schedule_target_hint')}
      </p>
      {failure && (
        <ErrorCard
          inline
          message={localize('com_ui_chats_load_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {!failure && chats.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={chats.isFetchingNextPage}
          onClick={() => void chats.fetchNextPage({ cancelRefetch: false })}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
    </div>
  );
}
