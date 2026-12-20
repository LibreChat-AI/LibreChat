import { connectionHookNeeds } from 'librechat-data-provider';
import type { ConnectionHookNeed, ConnectionHookRefusal } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/** What a token lacks to manage webhooks, in the words GitHub's own settings use for it. */
export const needLabels: Record<ConnectionHookNeed, TranslationKeys> = {
  repository_hooks: 'com_ui_events_need_repository_hooks',
  organization_hooks: 'com_ui_events_need_organization_hooks',
  'admin:repo_hook': 'com_ui_events_need_admin_repo_hook',
  'admin:org_hook': 'com_ui_events_need_admin_org_hook',
};

const TARGET = /^[A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100})?$/;

/**
 * The `detail` of a `subscription_hooks` refusal, when it reads as one: a repository or
 * organization name and, where GitHub said, a need this client words. Anything else is dropped,
 * so a server's text is never shown.
 */
export function hookRefusal(detail: unknown): ConnectionHookRefusal | null {
  if (detail == null || typeof detail !== 'object') return null;
  const { target, need } = detail as { target?: unknown; need?: unknown };
  if (typeof target !== 'string' || !TARGET.test(target)) return null;
  const known = (connectionHookNeeds as readonly unknown[]).includes(need);
  return known ? { target, need: need as ConnectionHookNeed } : { target };
}
