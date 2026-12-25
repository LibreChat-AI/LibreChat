import { useId } from 'react';
import { MessageSquare, User, Users } from 'lucide-react';
import { ChoiceCards, Label } from '@librechat/client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  dataService,
  MutationKeys,
  QueryKeys,
  CHANNEL_THREAD_CONTEXTS,
} from 'librechat-data-provider';
import type { AgentChannel, ChannelThreadContext } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import useNotify from '~/components/Channels/useNotify';
import { useLocalize } from '~/hooks';

const choices: Record<
  ChannelThreadContext,
  { label: TranslationKeys; help: TranslationKeys; Icon: LucideIcon }
> = {
  off: {
    label: 'com_ui_channels_thread_context_off',
    help: 'com_ui_channels_thread_context_off_help',
    Icon: MessageSquare,
  },
  own: {
    label: 'com_ui_channels_thread_context_own',
    help: 'com_ui_channels_thread_context_own_help',
    Icon: User,
  },
  everyone: {
    label: 'com_ui_channels_thread_context_everyone',
    help: 'com_ui_channels_thread_context_everyone_help',
    Icon: Users,
  },
};

/** Chooses whose messages of a Slack thread the agent reads besides the one that mentions it. */
export function ThreadContextField({
  value,
  onChange,
  disabled,
}: {
  value: ChannelThreadContext;
  onChange: (value: ChannelThreadContext) => void;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div className="space-y-2">
      <Label variant="field" id={`${id}-label`}>
        {localize('com_ui_channels_thread_context')}
      </Label>
      <ChoiceCards
        aria-labelledby={`${id}-label`}
        value={value}
        onChange={(next) => {
          const choice = CHANNEL_THREAD_CONTEXTS.find((option) => option === next);
          if (choice) onChange(choice);
        }}
        options={CHANNEL_THREAD_CONTEXTS.map((option) => {
          const { label, help, Icon } = choices[option];
          return {
            value: option,
            label: localize(label),
            description: localize(help),
            icon: <Icon className="size-5" strokeWidth={1.5} />,
          };
        })}
        disabled={disabled}
      />
    </div>
  );
}

/** The same choice for an existing connection; it applies from the next message on. */
export function ThreadContextSetting({
  channel,
  userId,
  tenantId,
  disabled,
}: {
  channel: AgentChannel;
  userId: string;
  tenantId?: string;
  disabled: boolean;
}) {
  const queryClient = useQueryClient();
  const notify = useNotify();
  const { agentId, channelId, threadContext = 'everyone' } = channel;
  const save = useMutation({
    mutationKey: [MutationKeys.agentChannels, userId, tenantId, agentId, channelId, 'thread'],
    mutationFn: (next: ChannelThreadContext) =>
      dataService.setAgentChannelThreadContext(agentId, channelId, next),
    onSuccess: () => {
      notify.success('com_ui_channels_thread_context_saved');
      return queryClient.invalidateQueries([QueryKeys.agentChannels, userId, tenantId, agentId]);
    },
    onError: (error) => notify.error(channelErrorLabel(error)),
  });
  return (
    <div className="space-y-2">
      {/* Not disabled while saving: that would drop the arrow keys' focus on every step. */}
      <ThreadContextField
        value={(save.isLoading && save.variables) || threadContext}
        onChange={(next) => !save.isLoading && next !== threadContext && save.mutate(next)}
        disabled={disabled}
      />
    </div>
  );
}
