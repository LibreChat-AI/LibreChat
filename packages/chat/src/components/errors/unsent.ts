import type { useLocalize } from '@librechat/client';
import type { PluginRefusal } from '../../core/errors';

/** One line for a message a plugin kept back, where there is no room for the card. */
export function getUnsentText(
  localize: ReturnType<typeof useLocalize>,
  { plugin, failed, reason }: PluginRefusal,
): string {
  if (failed) {
    return localize('com_ui_plugin_unsent_failed', { 0: plugin });
  }
  if (!reason) {
    return localize('com_ui_plugin_unsent_refused_bare', { 0: plugin });
  }
  return localize('com_ui_plugin_unsent_refused', { 0: plugin, 1: reason });
}
