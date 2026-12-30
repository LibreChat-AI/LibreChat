import { EModelEndpoint } from 'librechat-data-provider';
import type { AgentDisplay, TMessage } from 'librechat-data-provider';
import type {
  MessagePartsImageProps,
  MessagePartsMarkdownProps,
  MessagePartsFilePreviewProps,
} from '~/hooks/Chat/contract';
import { useOptionalMessagesConversation } from '~/Providers';
import MessageIcon from '~/components/Share/MessageIcon';
import FilePreviewDialog from '../FilePreviewDialog';
import { setAppPartRenderers } from './slots';
import MarkdownLite from '../MarkdownLite';
import Markdown from '../Markdown';
import Image from '../Image';

const agentMessage = { endpoint: EModelEndpoint.agents, isCreatedByUser: false } as TMessage;

/** Previews a file a reply names, the signed-in user's own or one of the chat's project. */
function FilePreview(props: MessagePartsFilePreviewProps) {
  const projectId = useOptionalMessagesConversation().conversation?.chatProjectId;
  return <FilePreviewDialog {...props} projectId={projectId} />;
}

setAppPartRenderers({
  renderMarkdown: ({
    content,
    variant,
    isLatestMessage,
    codeExecution,
  }: MessagePartsMarkdownProps) =>
    variant === 'lite' ? (
      <MarkdownLite content={content} codeExecution={codeExecution} />
    ) : (
      <Markdown content={content} isLatestMessage={isLatestMessage} />
    ),
  renderAgentIcon: (agent: AgentDisplay | undefined) => (
    <MessageIcon message={agentMessage} agent={agent} />
  ),
  renderImage: (props: MessagePartsImageProps) => <Image {...props} />,
  renderFilePreview: (props: MessagePartsFilePreviewProps) => <FilePreview {...props} />,
});
