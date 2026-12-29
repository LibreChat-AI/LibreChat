import { useMemo } from 'react';
import type { FindToolLabel } from '../../core/parts/toolLabels';
import { parseToolName } from '../../core/parts/toolLabels';
import { useMessagePartsHost } from '../host';

const none: FindToolLabel = () => undefined;

/** Looks up the host's words for the tools of its servers. Any other tool has none. */
export default function useToolLabels(): FindToolLabel {
  const { toolLabel, mcpServerNames, localize } = useMessagePartsHost().useToolCallChrome();
  return useMemo(() => {
    if (!toolLabel) return none;
    return (rawName) => {
      const { toolName, mcpServer } = parseToolName(rawName, mcpServerNames);
      return mcpServer ? toolLabel(toolName, mcpServer, localize) : undefined;
    };
  }, [toolLabel, mcpServerNames, localize]);
}
