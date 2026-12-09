import { lazy, useMemo } from 'react';
import { useLocalize } from '@librechat/client';
import { buildTree } from 'librechat-data-provider';
import type { TChatProject, TFile, TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode, RefObject } from 'react';
import type { ChatScreenMessagesProps, ChatScreenMessagesSlots } from './messages';
import type { ChatPaneProps } from './ChatPane';
import type { ChatPaneChrome } from './chrome';
import { useChatContext } from '../../react/chat/context';
import { getChatPaneChrome } from './chrome';
import { loadScreenMessages } from './load';
import { getChatPaneView } from './view';
import ChatPane from './ChatPane';

/** What the composer slot needs from the pane's decisions. */
export type ChatScreenComposerProps = {
  isLanding: boolean;
  /** A footer sits below the composer, so its clearance accounts for the bar. */
  footerBelow: boolean;
  /** The project a new chat starts in, on a project's welcome screen. */
  project?: TChatProject;
  /** The composer's placeholder on a project's welcome screen. */
  placeholder?: string;
};

export type { ChatScreenMessagesProps, ChatScreenMessagesSlots };

/** The package list, loaded when a conversation first shows; `ChatPane` suspends the column. */
const ScreenMessages = lazy(loadScreenMessages);

export type ChatScreenProps = Pick<
  ChatPaneProps,
  'index' | 'landing' | 'renderColumn' | 'starters'
> & {
  /** The routed conversation. */
  conversationId?: string;
  /** The session's messages, flat; `null` before it has any. */
  messages: TMessage[] | null;
  /** The conversation's files by id, which hydrate the files of the tree's messages. */
  fileMap?: Record<string, TFile>;
  /** The session is loading the routed conversation. */
  isLoading: boolean;
  /** The project the route opens a new chat in. */
  project?: TChatProject;
  /** The deployment shows the full footer on the welcome screen. */
  landingFooter: boolean | 'composer';
  /** The deployment configured footer content. */
  configuredFooter: boolean;
  /** The pane's header, given the pane's decisions (a subagent thread's parent, read-only). */
  renderHeader?: (chrome: ChatPaneChrome) => ReactNode;
  /** The badge of the routed conversation's project. */
  renderBadge?: (projectId: string) => ReactNode;
  /** Replaces the message list; the package list, filled with `messagesSlots`, by default. */
  renderMessages?: (props: ChatScreenMessagesProps) => ReactNode;
  /** The slots of the default message list. */
  messagesSlots?: ChatScreenMessagesSlots;
  /** The composer, unless the thread is read-only. */
  renderComposer?: (props: ChatScreenComposerProps) => ReactNode;
  /** The footer: the full one below the column or under the composer, or the configured one
   *  inside the composer band. */
  renderFooter?: (placement: 'full' | 'composer' | 'band') => ReactNode;
  /** Rendered beside the composer band, given the band and whether the welcome screen shows. */
  renderMascot?: (bandRef: RefObject<HTMLDivElement>, isLanding: boolean) => ReactNode;
};

/**
 * A chat screen: builds the message tree from the session, decides the pane's layout, heading,
 * footers, project and read-only state, and lays them out in `ChatPane`. The message list is the
 * package's own unless replaced; the app supplies its chrome (header, welcome screen, composer,
 * footer) as slots, and the slots that depend on a decision receive it instead of recomputing it.
 */
export default function ChatScreen({
  index = 0,
  conversationId,
  messages,
  fileMap,
  isLoading,
  project,
  landingFooter,
  configuredFooter,
  landing,
  renderColumn,
  starters,
  renderHeader,
  renderBadge,
  renderMessages,
  messagesSlots,
  renderComposer,
  renderFooter,
  renderMascot,
}: ChatScreenProps): ReactElement {
  const localize = useLocalize();
  const { conversation } = useChatContext();

  const messagesTree = useMemo(() => {
    const tree = buildTree({ messages, fileMap });
    return tree?.length === 0 ? null : (tree ?? null);
  }, [messages, fileMap]);

  const view = getChatPaneView({
    conversationId,
    isLoading,
    empty: conversation?.conversationId === conversationId && messages?.length === 0,
    hasMessages: messagesTree != null && messagesTree.length > 0,
  });
  const chrome = getChatPaneChrome({
    view,
    conversation,
    conversationId,
    project,
    landingFooter,
    configuredFooter,
  });
  const { landingProject } = chrome;

  return (
    <ChatPane
      index={index}
      view={view}
      heading={chrome.title ?? localize('com_ui_new_chat')}
      header={renderHeader?.(chrome)}
      badge={chrome.projectId != null ? renderBadge?.(chrome.projectId) : null}
      messages={
        renderMessages ? (
          renderMessages({ messagesTree, messages })
        ) : (
          <ScreenMessages messagesTree={messagesTree} messages={messages} slots={messagesSlots} />
        )
      }
      landing={landing}
      renderColumn={renderColumn}
      starters={chrome.readOnly ? null : starters}
      readOnlyNote={
        chrome.readOnly
          ? localize(
              chrome.parentConversationId != null
                ? 'com_ui_subagent_thread_read_only'
                : 'com_ui_conversation_read_only',
            )
          : undefined
      }
      composer={renderComposer?.({
        isLanding: view.isLanding,
        footerBelow: chrome.footerBelow,
        project: landingProject,
        placeholder:
          landingProject != null
            ? localize('com_ui_new_chat_in_project', { name: landingProject.name })
            : undefined,
      })}
      composerFooter={chrome.composerFooter ? renderFooter?.('composer') : null}
      bandFooter={chrome.bandFooter ? renderFooter?.('band') : null}
      footer={chrome.fullFooter && !chrome.composerFooter ? renderFooter?.('full') : null}
      renderMascot={renderMascot ? (bandRef) => renderMascot(bandRef, view.isLanding) : undefined}
    />
  );
}
