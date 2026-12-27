import { ContentParts as ChatContentParts } from '@librechat/chat/components';
import type { ContentPartsProps, ContentPartsSlots } from '@librechat/chat/components';
import { useSubagentAttachmentCallsQueries } from '~/data-provider';
import { useMCPAppsPolicy } from '~/Providers/MCPAppsPolicyContext';
import NeededSecrets from '~/components/Secrets/own/Needed';
import { MCPAppViews } from '~/components/MCPUIResource';
import WorkspaceChanges from './Parts/WorkspaceChanges';
import EditContentParts from './EditContentParts';
import Sources from '~/components/Web/Sources';
import { useColumnBranch } from './branch';
import { renderers } from './Part';

/**
 * What this app adds to the chat package's content renderer: its own part cards, embedded MCP
 * Apps, the workspace changes row, the message editor, search sources, the branch a column's
 * header offers, the values a reply's commands had to do without and the query for files a subagent's stored transcript owns. One object for the
 * life of the app, as the renderer requires.
 */
export const contentSlots: ContentPartsSlots = {
  renderers,
  renderAppViews: (attachments) => <MCPAppViews attachments={attachments} />,
  renderApp: (resource, ordinal) => <MCPAppViews resources={[resource]} ordinalStart={ordinal} />,
  useAppsEnabled: () => useMCPAppsPolicy().enabled,
  renderWorkspaceChanges: (changes) => <WorkspaceChanges attachments={changes} />,
  renderAfter: ({ content }) => <NeededSecrets content={content} />,
  renderEdit: (props) => <EditContentParts {...props} />,
  renderSources: (props) => <Sources {...props} />,
  useColumnBranch,
  useSubagentAttachmentCalls: useSubagentAttachmentCallsQueries,
};

/** The package's renderer with this app's slots, for the surfaces that draw it directly. */
export default function ContentParts(props: Omit<ContentPartsProps, 'slots'>) {
  return <ChatContentParts {...props} slots={contentSlots} />;
}
