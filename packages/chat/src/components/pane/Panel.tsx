import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Button, useLocalize } from '@librechat/client';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Constants, ContentTypes, QueryKeys } from 'librechat-data-provider';
import type { StoredContentPart, TMessage } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { ChatBackend, ChatBackendOptions } from '../../core/transport/backend';
import type { ContentPartsSlots } from '../contentTypes';
import type { ChatRootProps } from './Root';
import {
  ConversationFilesProvider,
  MediaBaseContext,
  ProtectedImageContext,
} from '../../react/parts/media';
import { createChatBackend } from '../../core/transport/backend';
import { ChatComposer } from '../composer/ChatComposer';
import { useFilesHost } from '../../react/files';
import { ContentParts } from '../ContentParts';
import { ChatTranscript } from './Transcript';
import MessageFiles from '../messages/Files';
import { ChatHistory } from './ChatHistory';
import { Downloads } from './Downloads';
import { backendId } from './backend';
import { ChatRoot } from './Root';

export type ChatPanelProps = ChatBackendOptions & {
  /** Non-secret account or tenant identity; change it on account switches, not token refresh. */
  sessionKey: string;
  theme?: ChatRootProps['theme'];
  slots?: ContentPartsSlots;
  enterToSend?: boolean;
};

/** An external chat surface with package-owned history, agent selection, transcript and composer. */
export function ChatPanel({
  baseUrl,
  headers,
  extendPayload,
  sessionKey,
  theme,
  slots,
  enterToSend,
}: ChatPanelProps): ReactElement {
  const hooks = useRef({ headers, extendPayload });
  useEffect(() => {
    hooks.current = { headers, extendPayload };
  }, [headers, extendPayload]);
  const backend = useMemo(
    () =>
      createChatBackend({
        baseUrl,
        headers: () => hooks.current.headers(),
        extendPayload: (payload) => hooks.current.extendPayload?.(payload) ?? {},
      }),
    [baseUrl],
  );
  const key = JSON.stringify([backendId(backend), sessionKey]);
  return (
    <ChatRoot key={key} backend={backend} theme={theme} sessionKey={sessionKey}>
      <MediaBaseContext.Provider value={baseUrl.replace(/\/+$/, '')}>
        <ProtectedImageContext.Provider value={backend.downloadCodeOutput ?? null}>
          <Downloads backend={backend}>
            <Panel
              backend={backend}
              sessionKey={sessionKey}
              slots={slots}
              enterToSend={enterToSend}
            />
          </Downloads>
        </ProtectedImageContext.Provider>
      </MediaBaseContext.Provider>
    </ChatRoot>
  );
}

function Panel({
  backend,
  sessionKey,
  slots,
  enterToSend,
}: Pick<ChatPanelProps, 'sessionKey' | 'slots' | 'enterToSend'> & {
  backend: ChatBackend;
}): ReactElement {
  const localize = useLocalize();
  const client = useQueryClient();
  const [id, setId] = useState<string>(Constants.NEW_CONVO);
  const [revision, reset] = useState(0);
  const [agent, select] = useState('');
  const scope = backendId(backend);
  const agents = useInfiniteQuery({
    queryKey: [QueryKeys.agents, scope, sessionKey],
    queryFn: ({ pageParam, signal }) =>
      backend.listAgents(typeof pageParam === 'string' ? pageParam : undefined, signal),
    getNextPageParam: (page) => (page.has_more ? page.after || undefined : undefined),
  });
  const options = useMemo(() => {
    const result = new Map<string, string>();
    for (const page of agents.data?.pages ?? []) {
      for (const agent of page.data) result.set(agent.id, agent.name || agent.id);
    }
    return Array.from(result);
  }, [agents.data]);
  return (
    <div className="text-text-primary flex flex-col gap-3">
      <Button
        type="button"
        onClick={() => {
          setId(Constants.NEW_CONVO);
          reset((value) => value + 1);
        }}
      >
        {localize('com_ui_new_chat')}
      </Button>
      <ChatHistory backend={backend} sessionKey={sessionKey} conversationId={id} onSelect={setId} />
      <label>
        {localize('com_ui_select_agent')}{' '}
        <select value={agent} onChange={(event) => select(event.target.value)}>
          <option value="">{localize('com_ui_select_agent')}</option>
          {options.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {agents.isFetching && <p role="status">{localize('com_ui_loading')}</p>}
      {agents.isError && (
        <div role="alert">
          {localize('com_agents_error_title')}
          <Button type="button" onClick={() => void agents.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      {agents.hasNextPage && (
        <Button
          type="button"
          disabled={agents.isFetching}
          onClick={() => void agents.fetchNextPage()}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
      <ChatTranscript
        key={revision}
        backend={backend}
        sessionKey={sessionKey}
        conversationId={id}
        agentId={agent}
      >
        {({ messages, recovering, send, stop }) => (
          <>
            <Rows messages={messages} recovering={recovering} slots={slots} />
            {recovering && stop && (
              <Button type="button" onClick={stop}>
                {localize('com_nav_stop_generating')}
              </Button>
            )}
            <ChatComposer
              enterToSend={enterToSend}
              ready={!!send && !!agent && !recovering}
              onSend={async (text) => {
                if (!send) return false;
                const rows = branch(messages);
                const accepted = await send(
                  text,
                  rows[rows.length - 1]?.messageId ?? Constants.NO_PARENT,
                );
                if (accepted)
                  void client.invalidateQueries({
                    queryKey: [QueryKeys.allConversations, scope, sessionKey],
                  });
                return accepted;
              }}
            />
          </>
        )}
      </ChatTranscript>
    </div>
  );
}

function branch(messages: TMessage[]): TMessage[] {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const rows: TMessage[] = [];
  let row: TMessage | undefined = messages[messages.length - 1];
  while (row) {
    rows.push(row);
    byId.delete(row.messageId);
    row = byId.get(row.parentMessageId ?? '');
  }
  return rows.reverse();
}

function content(message: TMessage): StoredContentPart[] {
  return message.content ?? [{ type: ContentTypes.TEXT, text: message.text }];
}

function Rows({
  messages,
  recovering,
  slots,
}: Pick<ChatPanelProps, 'slots'> & {
  messages: Parameters<typeof branch>[0];
  recovering: boolean;
}): ReactElement {
  const rows = branch(messages);
  return (
    <ConversationFilesProvider messages={messages}>
      {rows.map((message, index) => (
        <Fragment key={message.messageId}>
          <StoredFiles files={message.files} />
          <ContentParts
            messageId={message.messageId}
            conversationId={message.conversationId}
            content={content(message)}
            attachments={message.attachments}
            slots={slots}
            isCreatedByUser={message.isCreatedByUser}
            showThinking={false}
            isLast={index === rows.length - 1}
            isLatestMessage={index === rows.length - 1}
            isSubmitting={recovering && index === rows.length - 1 && !message.isCreatedByUser}
          />
        </Fragment>
      ))}
    </ConversationFilesProvider>
  );
}

function StoredFiles({ files }: { files: TMessage['files'] }): ReactElement {
  const { useAttachmentDownload } = useFilesHost();
  return (
    <>
      {files?.map((file, index) => (
        <StoredFile key={file.file_id ?? index} file={file} useDownload={useAttachmentDownload} />
      ))}
    </>
  );
}

function StoredFile({
  file,
  useDownload,
}: {
  file: NonNullable<TMessage['files']>[number];
  useDownload: ReturnType<typeof useFilesHost>['useAttachmentDownload'];
}): ReactElement {
  const download = useDownload({
    href: file.filepath ?? '',
    filename: file.filename ?? '',
    fileId: file.file_id,
    user: file.user,
    source: file.source,
  });
  return <MessageFiles files={[file]} onOpen={(_file, event) => download(event)} />;
}
