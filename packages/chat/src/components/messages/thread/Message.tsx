import { isAssistantsEndpoint } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { ThreadMessageProps } from '../../../react/messages/types';
import { ArtifactRevisionsContext } from '../../../react/message';
import MessageContent from '../MessageContent';
import MessageParts from '../MessageParts';
import Message from '../Message';

/** One message row of the thread: assistants parts, content parts, or plain text. */
export default function ThreadMessage(props: ThreadMessageProps): ReactElement {
  const { message } = props;
  let Component = Message;
  if (message.content) {
    Component = isAssistantsEndpoint(message.endpoint) ? MessageParts : MessageContent;
  }
  return (
    <ArtifactRevisionsContext.Provider value={message.artifactRevisions}>
      <Component {...props} />
    </ArtifactRevisionsContext.Provider>
  );
}
