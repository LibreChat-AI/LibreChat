import { Unplug } from 'lucide-react';
import { useLocalize } from '@librechat/client';
import type { TMessage } from 'librechat-data-provider';
import { useMessagePartsHost } from '../../react/host';
import { readStrings } from '../../core/errors';

/** The MCP servers this reply was written without, since their sign-in was refused. */
export const getRefusedServers = (message?: TMessage | null): string[] =>
  readStrings(message?.metadata, 'mcpRefused');

/**
 * Says which servers a reply was written without and what the reader can do about it. A note, not
 * an error: the reply itself is fine. Each server has its own line, so that no language has to
 * bend one sentence around a list.
 */
export default function RefusedServersNotice({
  message,
}: {
  message: TMessage;
}): React.ReactElement | null {
  const localize = useLocalize();
  const { mcpServerTitle } = useMessagePartsHost().useToolCallChrome();
  const servers = getRefusedServers(message);
  if (servers.length === 0) {
    return null;
  }
  return (
    <div className="text-text-secondary my-1 flex items-start gap-2 text-xs">
      <Unplug className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div className="flex min-w-0 flex-col gap-1">
        {servers.map((server) => (
          <p key={server} className="text-pretty wrap-anywhere">
            {localize('com_ui_mcp_refused_note', { 0: mcpServerTitle?.(server) ?? server })}
          </p>
        ))}
      </div>
    </div>
  );
}
