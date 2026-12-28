import { useCallback } from 'react';
import type { AgentSecretsResponse } from 'librechat-data-provider';
import { findGone, findSecret, findUse, isLacking } from './uses';
import { useLocalize } from '~/hooks';

export interface SecretLine {
  /** Left out while it uses none, though it could. */
  text?: string;
  /** Whether the tool does not run until somebody does something about it. */
  alert?: boolean;
}

/**
 * What a tool of the agent uses, in a few words for its line in the list. Where the operator
 * turned secrets off, a tool that uses one does not run until the secret is removed.
 */
export function useSecretLine(
  data?: AgentSecretsResponse,
  isOff = false,
): (key: string) => SecretLine | undefined {
  const localize = useLocalize();
  return useCallback(
    (key) => {
      if (isOff) {
        return data?.secrets.some(({ uses }) => uses.fields?.some((use) => use.tool === key))
          ? { alert: true, text: localize('com_ui_secret_line_off') }
          : undefined;
      }
      const tool = data?.tools.find((item) => item.tool === key);
      if (data == null || tool == null) return undefined;
      const { secrets } = data;
      const isGone = findGone(tool, secrets).length > 0;
      if (tool.fields.length === 0 && !isGone) return undefined;
      const uses = tool.fields.flatMap(({ name }) => {
        const place = { tool: key, field: name };
        const secret = findSecret(secrets, place);
        return secret ? [{ secret, changed: findUse(secret, place)?.changed === true }] : [];
      });
      if (uses.length === 0) {
        return isGone ? { alert: true, text: localize('com_ui_secret_line_gone') } : {};
      }
      const lost = uses.find(({ secret }) => !secret.saved);
      if (lost) {
        return {
          alert: true,
          text: localize('com_ui_secret_needs_value', { 0: lost.secret.name }),
        };
      }
      if (uses.some(({ changed }) => changed)) {
        return { alert: true, text: localize('com_ui_secret_line_changed') };
      }
      const { fields } = tool;
      if (fields.length > 1 && fields.some(({ required }) => required)) {
        return {
          alert: fields.some((field) => isLacking(tool, field, secrets)),
          text: localize('com_ui_secret_line_set', { 0: uses.length, 1: fields.length }),
        };
      }
      const names = new Set(uses.map(({ secret }) => secret.name));
      const text =
        names.size === 1
          ? uses[0].secret.name
          : localize('com_ui_secret_count_used', { count: names.size });
      return { text };
    },
    [data, isOff, localize],
  );
}
