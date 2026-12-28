import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentSecret, AgentSecretRefusal } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { formatDate } from '~/components/Nav/SettingsTabs/ApiKeys/utils';
import { useAuthContext, useLocalize } from '~/hooks';

export const REFUSAL_TEXT: Record<AgentSecretRefusal, TranslationKeys> = {
  agent_not_found: 'com_ui_secret_error_agent',
  secret_not_found: 'com_ui_secret_error_gone',
  secrets_disabled: 'com_ui_secret_error_disabled',
  invalid_request: 'com_ui_secret_error_save',
  invalid_name: 'com_ui_secret_error_name',
  invalid_value: 'com_ui_secret_error_value',
  invalid_hosts: 'com_ui_secret_error_host',
  hosts_needed: 'com_ui_secret_error_host_needed',
  note_too_long: 'com_ui_secret_error_note',
  name_taken: 'com_ui_secret_error_taken',
  too_many_secrets: 'com_ui_secret_error_limit',
  values_too_long: 'com_ui_secret_error_together',
  value_needed: 'com_ui_secret_error_value_needed',
  internal_error: 'com_ui_secret_error_save',
};

export function useDate(): (date?: string) => string {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  return useCallback((date) => (date == null ? '' : formatDate(date, locale)), [locale]);
}

/** Who saved the value of a secret, and when. */
export function useSavedLine(): (secret: AgentSecret) => string {
  const localize = useLocalize();
  const date = useDate();
  const { user } = useAuthContext();
  return useCallback(
    ({ saved, lost, setBy, setAt }) => {
      if (lost) return localize('com_ui_secret_lost');
      if (!saved) return localize('com_ui_secret_unsaved');
      const day = date(setAt);
      if (setBy != null && setBy.id === user?.id) {
        return localize('com_ui_secret_saved_by_you', { 0: day });
      }
      return setBy?.name
        ? localize('com_ui_secret_saved_by', { 0: setBy.name, 1: day })
        : localize('com_ui_secret_saved_on', { 0: day });
    },
    [localize, date, user?.id],
  );
}
