import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { useMessagePartsHost } from '../../react/host';
import { readStrings } from '../../core/errors';
import { ErrorBody } from './parts';

/** The agent could not start, because the sign-in of the MCP servers it needs was refused. */
export default function ServerSignInError({ json }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const { mcpServerTitle } = useMessagePartsHost().useToolCallChrome();
  const named = readStrings(json, 'servers');
  const servers = named.length > 0 ? named : [localize('com_ui_mcp_server')];
  return (
    <ErrorBody>
      {servers.map((server) => (
        <p key={server}>
          {localize('com_ui_mcp_error_sign_in_refused', { 0: mcpServerTitle?.(server) ?? server })}
        </p>
      ))}
    </ErrorBody>
  );
}
