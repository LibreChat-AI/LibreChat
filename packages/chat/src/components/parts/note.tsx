import { createContext, useContext } from 'react';
import { useLocalize } from '@librechat/client';
import type { PartMetadata } from 'librechat-data-provider';

const ToolNoteContext = createContext<string | undefined>(undefined);

/** The words for how a call ended without a result, such as "nothing found". */
export function useToolNote(): string | undefined {
  return useContext(ToolNoteContext);
}

const SEARCHES = new Set(['web_search', 'file_search', 'search_workspace', 'tool_search']);

/** Supplies the call's own words to its row without widening every specialized card's props. */
export function ToolNote({
  name = '',
  cause,
  children,
}: {
  name?: string;
  cause: PartMetadata['cause'];
  children: React.ReactNode;
}): React.ReactElement {
  const localize = useLocalize();
  let note: string | undefined;
  if (cause === 'timeout') {
    note = localize('com_ui_command_timed_out');
  } else if (cause === 'unstarted') {
    note = localize('com_ui_tool_unstarted');
  } else if (cause === 'empty') {
    /** Only a search sets out to find something. Any other tool may be done without an answer. */
    note = localize(SEARCHES.has(name) ? 'com_ui_tool_nothing_found' : 'com_ui_tool_empty');
  }
  return <ToolNoteContext.Provider value={note}>{children}</ToolNoteContext.Provider>;
}

/** The quiet form, for a row whose call finished. A failed row says it in place of "failed". */
export function QuietNote({ children }: { children: string }): React.ReactElement {
  return <span className="text-text-secondary shrink-0 font-normal">· {children}</span>;
}
