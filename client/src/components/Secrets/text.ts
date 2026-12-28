import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Tools } from 'librechat-data-provider';
import type {
  AgentSecret,
  AgentSecretTool,
  AgentSecretField,
  AgentSecretRefusal,
} from 'librechat-data-provider';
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
  invalid_tool: 'com_ui_secret_error_tool',
  hosts_needed: 'com_ui_secret_error_host_needed',
  note_too_long: 'com_ui_secret_error_note',
  name_taken: 'com_ui_secret_error_taken',
  too_many_secrets: 'com_ui_secret_error_limit',
  values_too_long: 'com_ui_secret_error_together',
  value_needed: 'com_ui_secret_error_value_needed',
  internal_error: 'com_ui_secret_error_save',
};

export const BLOCKED_TEXT: Record<NonNullable<AgentSecretTool['blocked']>, TranslationKeys> = {
  signs_in: 'com_ui_secret_tool_signs_in',
  no_key: 'com_ui_secret_tool_no_key',
  unavailable: 'com_ui_secret_tool_unavailable',
};

/** The services of web search, as they write their names. */
const SERVICES: Record<string, string> = {
  serper: 'Serper',
  searxng: 'SearXNG',
  firecrawl: 'Firecrawl',
  tavily: 'Tavily',
  keenable: 'Keenable',
  jina: 'Jina',
  cohere: 'Cohere',
};

/** What a tool calls a field. Web search names its settings, by service and kind. */
export function useFieldTitle(): (field: AgentSecretField) => string {
  const localize = useLocalize();
  return useCallback(
    ({ name, title }) => {
      if (title) return title;
      const service = SERVICES[/^[a-z]+/.exec(name)?.[0] ?? ''];
      if (!service) return name;
      return localize(
        name.endsWith('ApiKey') ? 'com_ui_secret_field_key' : 'com_ui_secret_field_url',
        { 0: service },
      );
    },
    [localize],
  );
}

export function useToolName(): (tool: AgentSecretTool) => string {
  const localize = useLocalize();
  return useCallback(
    ({ tool, name }) => name ?? (tool === Tools.web_search ? localize('com_ui_web_search') : tool),
    [localize],
  );
}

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
