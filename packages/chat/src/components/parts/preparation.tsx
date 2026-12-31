import { createContext, useContext } from 'react';
import { useLocalize } from '@librechat/client';
import { Constants, actionDelimiter } from 'librechat-data-provider';
import type { ToolPreparationInput } from '../../core/parts/preparation';
import type { PauseLabel } from '../../react/parts/pause';
import { isToolCallPreparing } from '../../core/parts/preparation';
import { getToolDisplayLabel } from '../../core/parts/toolLabels';
import { isArtifactWriter } from '../../core/parts/exhibit';
import { ToolPauseContext } from '../../react/parts/pause';

const ToolPreparationContext = createContext<string | undefined>(undefined);

export function useToolPreparation(): string | undefined {
  return useContext(ToolPreparationContext);
}

/** The host supplies the call's preparation state without widening every specialized card's props. */
export function ToolPreparation({
  call,
  isSubmitting,
  pause,
  children,
}: {
  call: ToolPreparationInput & { name?: string };
  isSubmitting: boolean;
  pause?: PauseLabel;
  children: React.ReactNode;
}): React.ReactElement | null {
  const localize = useLocalize();
  const name = call.name ?? '';
  const waiting = isSubmitting && call.runStepStatus == null && pause ? localize(pause) : undefined;
  let text: string | undefined;
  /** Generic integration cards own their configured MCP/action name parsing. */
  const usesIntegrationName =
    name.includes(Constants.mcp_delimiter) || name.includes(actionDelimiter);
  /** An artifact is written in the arguments, so its card names it while they arrive. */
  const namesItself = usesIntegrationName || isArtifactWriter(name);
  if (isSubmitting && !waiting && !namesItself && isToolCallPreparing(call)) {
    const label = getToolDisplayLabel(name, localize);
    text = label
      ? localize('com_ui_tool_preparing', { 0: label })
      : localize('com_ui_preparing_action');
  }
  return (
    <ToolPauseContext.Provider value={waiting}>
      <ToolPreparationContext.Provider value={text}>{children}</ToolPreparationContext.Provider>
    </ToolPauseContext.Provider>
  );
}
