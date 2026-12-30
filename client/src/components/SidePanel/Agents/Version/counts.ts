import type { VersionRecord } from './types';
import type { useLocalize } from '~/hooks';

function countItems(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

export function versionCounts(version: VersionRecord, localize: ReturnType<typeof useLocalize>) {
  const toolsCount = countItems(version.tools);
  const capabilitiesCount = countItems(version.capabilities);
  const summaryChips: Array<{ key: string; label: string }> = [];
  if (toolsCount > 0) {
    summaryChips.push({
      key: 'tools',
      label: localize(toolsCount === 1 ? 'com_ui_tools_count_one' : 'com_ui_tools_count', {
        count: toolsCount,
      }),
    });
  }
  if (capabilitiesCount > 0) {
    summaryChips.push({
      key: 'capabilities',
      label: localize(
        capabilitiesCount === 1 ? 'com_ui_capabilities_count_one' : 'com_ui_capabilities_count',
        { count: capabilitiesCount },
      ),
    });
  }

  return summaryChips;
}
