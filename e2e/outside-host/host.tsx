import { createInstance } from 'i18next';
import { hasParallelLanes } from '@librechat/chat';
import en from '@librechat/chat/locales/en.json';
import { PortalProvider, ThemeProvider } from '@librechat/client';
import { initReactI18next, I18nextProvider } from 'react-i18next';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMessagePartsHost, MessagePartsHostProvider } from '@librechat/chat/react';
import { ContentRow, useAttachments, contentPartsRenderer } from '@librechat/chat/components';
import type { ApprovalResumeHost, MessagePartsHost } from '@librechat/chat/react';
import type { ContentPartsSlots } from '@librechat/chat/components';
import type { ReactNode } from 'react';

/**
 * An app that is not LibreChat, drawing a conversation with `@librechat/chat` alone: the package's
 * rows and parts, its compiled stylesheet, its shipped strings and the client package's theme. A
 * page with no server has no user, files, agents or MCP servers, so its host names only the two
 * things it does know and takes the package's own for every other member.
 */

const i18n = createInstance();
void i18n.use(initReactI18next).init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
});

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/**
 * MCP Apps are the host's to run. This page has no App runtime, so it marks where each one goes;
 * the check compares that position, not what an App draws.
 */
export const outsideSlots: ContentPartsSlots = {
  renderApp: (occurrence, ordinal) => (
    <div data-outside-app={occurrence.resource.uri} data-ordinal={ordinal} />
  ),
};

/**
 * How a paused run resumes, which an app supplies the way LibreChat does. This page talks to no
 * server, so it sends nothing; it is here so a paused call draws the controls an app that can
 * answer it would show.
 */
const resume: ApprovalResumeHost = {
  readFields: () => ({ conversationId: 'outside' }),
  submitToolApproval: () => undefined,
  submitAskAnswer: () => undefined,
  readMessages: () => null,
};

/**
 * Every member left out is the package's own, which follows LibreChat's default settings, so a
 * difference the check finds is the package's.
 */
export const outsideHost: MessagePartsHost = createMessagePartsHost({
  renderContentParts: contentPartsRenderer(outsideSlots),
  useApprovalResumeHost: () => resume,
});

/** The providers an outside app wraps the chat in, per the package README. */
export function OutsideProviders({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <MessagePartsHostProvider host={outsideHost}>
            <PortalProvider className="librechat">
              <div className="librechat">{children}</div>
            </PortalProvider>
          </MessagePartsHostProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </ThemeProvider>
  );
}

type Message = Record<string, unknown> & {
  messageId: string;
  isCreatedByUser?: boolean;
  content?: unknown[];
};

/** One message as the row LibreChat's chat view draws for it. */
function OutsideRow({
  message,
  conversation,
  index,
  isLast,
  isSubmitting,
}: {
  message: Message;
  conversation: Record<string, unknown>;
  index: number;
  isLast: boolean;
  isSubmitting: boolean;
}) {
  const { attachments, searchResults } = useAttachments({
    messageId: message.messageId,
    attachments: message.attachments as never,
  });
  return (
    <ContentRow
      message={message as never}
      conversation={conversation as never}
      index={index}
      label={message.isCreatedByUser ? 'You' : String(message.sender ?? 'Assistant')}
      iconData={
        { endpoint: String(message.endpoint ?? ''), model: String(message.model ?? '') } as never
      }
      hasConfiguredSender={false}
      isLast={isLast}
      isLatestMessage={isLast}
      isSubmitting={isLast && isSubmitting}
      edit={false}
      enterEdit={() => undefined}
      attachments={attachments}
      searchResults={searchResults}
      hasParallelContent={hasParallelLanes(message.content as never)}
      fullWidth={false}
      toolbar={null}
    />
  );
}

/** A conversation's messages, one row each. */
export function OutsideConversation({
  conversation,
  messages,
  isSubmitting = false,
}: {
  conversation: Record<string, unknown>;
  messages: Message[];
  isSubmitting?: boolean;
}) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6" data-outside-host>
      {messages.map((message, index) => (
        <OutsideRow
          key={message.messageId}
          message={message}
          conversation={conversation}
          index={index}
          isLast={index === messages.length - 1}
          isSubmitting={isSubmitting}
        />
      ))}
    </main>
  );
}
