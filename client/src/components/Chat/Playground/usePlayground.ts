import { useAtomValue, useSetAtom } from 'jotai';
import { useQuery } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { activePlayground, playgroundSession, exitPlayground } from './state';

export function usePlaygroundState(conversationId: string | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: [QueryKeys.playground, conversationId],
    queryFn: () => dataService.getPlayground(conversationId!),
    enabled: !!conversationId && enabled,
    retry: false,
  });
}

export function usePlayground(conversationId: string, offered: boolean, open: boolean) {
  const active = useAtomValue(activePlayground) === conversationId;
  const setSession = useSetAtom(playgroundSession);
  const exit = useSetAtom(exitPlayground);
  const { data, isFetching, isError } = usePlaygroundState(
    conversationId,
    offered && (open || active),
  );
  return {
    active,
    offered:
      offered &&
      data != null &&
      !isError &&
      (!data.reason || data.reason === 'conversation_busy' || active),
    disabled: !active && (isFetching || !!data?.reason),
    toggle: () => {
      if (active) exit();
      else if (offered && data && !data.reason && !isFetching && !isError)
        setSession({ conversationId });
    },
  };
}

export function playgroundReason(code?: string): TranslationKeys {
  switch (code) {
    case 'playground_shared':
      return 'com_ui_playground_shared';
    case 'playground_stale':
      return 'com_ui_playground_stale';
    case 'conversation_busy':
      return 'com_ui_playground_busy';
    case 'compaction_history_locked':
      return 'com_ui_playground_compacted';
    case 'assistants_history_locked':
      return 'com_ui_playground_assistants';
    case 'agent_history_locked':
      return 'com_ui_delete_message_agent_thread';
    default:
      return 'com_ui_save_message_error';
  }
}
