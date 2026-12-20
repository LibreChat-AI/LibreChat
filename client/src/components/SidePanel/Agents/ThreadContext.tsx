import { useId } from 'react';
import { Alert, Dropdown, Label } from '@librechat/client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  dataService,
  MutationKeys,
  QueryKeys,
  CHANNEL_THREAD_CONTEXTS,
} from 'librechat-data-provider';
import type { AgentChannel, ChannelThreadContext } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useLocalize } from '~/hooks';

const labels: Record<ChannelThreadContext, TranslationKeys> = {
  off: 'com_ui_channels_thread_context_off',
  own: 'com_ui_channels_thread_context_own',
  everyone: 'com_ui_channels_thread_context_everyone',
};

/**
 * What a new connection starts with. A `per_user` run has the asking person's access, so other
 * people's messages stay out of it unless the owner lets them in.
 */
export const defaultThreadContext = (mode: AgentChannel['credentialMode']): ChannelThreadContext =>
  mode === 'per_user' ? 'own' : 'everyone';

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
    <div className="space-y-1.5">
      <Label id={`${id}-label`}>{localize('com_ui_channels_thread_context')}</Label>
      <Dropdown
        variant="field"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-help`}
        value={value}
        onChange={(next) => {
          const choice = CHANNEL_THREAD_CONTEXTS.find((option) => option === next);
          if (choice) onChange(choice);
        }}
        options={CHANNEL_THREAD_CONTEXTS.map((option) => ({
          value: option,
          label: localize(labels[option]),
        }))}
        disabled={disabled}
      />
      <p id={`${id}-help`} className="text-text-secondary text-xs">
        {localize(
          value === 'everyone'
            ? 'com_ui_channels_thread_context_everyone_help'
            : 'com_ui_channels_thread_context_help',
        )}
      </p>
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
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const { agentId, channelId, threadContext = 'everyone' } = channel;
  const save = useMutation({
    mutationKey: [MutationKeys.agentChannels, userId, tenantId, agentId, channelId, 'thread'],
    mutationFn: (next: ChannelThreadContext) =>
      dataService.setAgentChannelThreadContext(agentId, channelId, next),
    onSuccess: () =>
      queryClient.invalidateQueries([QueryKeys.agentChannels, userId, tenantId, agentId]),
  });
  return (
    <div className="space-y-2">
      <ThreadContextField
        value={(save.isLoading && save.variables) || threadContext}
        onChange={(next) => next !== threadContext && save.mutate(next)}
        disabled={disabled || save.isLoading}
      />
      {save.isError && <Alert variant="error">{localize(channelErrorLabel(save.error))}</Alert>}
    </div>
  );
}
