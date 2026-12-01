import type { TranslationKeys } from '~/hooks/useLocalize';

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
