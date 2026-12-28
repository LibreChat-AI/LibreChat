import { memo, useState, useCallback, useContext } from 'react';
import Cookies from 'js-cookie';
import { buildTree } from 'librechat-data-provider';
import { useSetAtom, useAtom, useStore } from 'jotai';
import { useRecoilState, useRecoilValue } from 'recoil';
import { activeSubagentPanel } from '@librechat/chat/react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { SharedSubagentActivityDialog } from '@librechat/chat/components';
import { useGetSharedMessages } from 'librechat-data-provider/react-query';
import {
  Settings,
  RefreshCw,
  ChevronLeft,
  CalendarDays,
  ExternalLink,
  MessageSquarePlus,
} from 'lucide-react';
import {
  Spinner,
  Button,
  OGDialog,
  Separator,
  ThemeContext,
  OGDialogTitle,
  useMediaQuery,
  OGDialogHeader,
  OGDialogContent,
  OGDialogTrigger,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  CodeHighlightThrottleContext,
  normalizeCodeHighlightThrottleMs,
} from '~/components/Chat/Messages/Content/Parts/useLazyHighlight';
import {
  useProjectChatQuery,
  useSharedViewConfig,
  useForkSharedConvoMutation,
} from '~/data-provider';
import { DEFAULT_APP_TITLE, getResponseStatus, selectActiveBranchTail } from '~/utils';
import { siblingIdxFamily, siblingKey } from '~/components/Chat/Messages/Thread/state';
import AnalyticsConsentToggle from '../Nav/SettingsTabs/Data/AnalyticsConsent';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { useDeploymentThemeOverride } from '~/Providers/DeploymentTheme';
import { useLocalize, useDocumentTitle, useAuthContext } from '~/hooks';
import { ThemeSelector, LangSelector } from '~/components/Appearance';
import { ShareMessagesProvider } from './ShareMessagesProvider';
import ArtifactReader from '~/components/Exhibit/shared/Reader';
import { formatSharedBy } from '~/components/Projects/format';
import { ShareArtifactsContainer } from './ShareArtifacts';
import { projectPath } from '~/components/Projects/links';
import AnalyticsConsent from '../System/AnalyticsConsent';
import { hasAnalyticsGtmId } from '~/store/analytics';
import useLoadFailure from '~/hooks/useLoadFailure';
import { isUnavailableError } from '~/utils/errors';
import AppChatSurface from '../Chat/Surface';
import { LoadError } from '~/components/ui';
import { ShareContext } from '~/Providers';
import MessagesView from './MessagesView';
import Footer from '../Chat/Footer';
import store from '~/store';

/** Root sibling-index key used by the shared MessagesView/MultiMessage tree. */
const SHARED_CONVO_KEY = 'shared-conversation';

/** A shared chat, read only: opened by its link, or by a member of the project it is shared with. */
function SharedView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { showToast } = useToastContext();
  const { isAuthReady } = useAuthContext();
  const { theme, setTheme } = useContext(ThemeContext);
  const { shareId: linkId, projectId, chatId } = useParams();
  const shareId = projectId ? chatId : linkId;
  const run = useSetAtom(runPlaygroundAction);
  const jotaiStore = useStore();
  const [subagentSelection, setSubagentSelection] = useAtom(activeSubagentPanel);
  const {
    data: config,
    isError: configFailed,
    isInitialLoading: configLoading,
  } = useSharedViewConfig({ shareId, projectId }, isAuthReady);
  useDeploymentThemeOverride(config != null || configFailed, config?.interface?.theme);
  const link = useGetSharedMessages(shareId ?? '', { enabled: isAuthReady && !projectId });
  const shared = useProjectChatQuery(projectId, chatId, isAuthReady);
  const { isLoading, isFetching, refetch } = projectId ? shared : link;
  /** Ended while it was on screen: nothing of it stays. */
  const isGone = shared.isError && getResponseStatus(shared.error) === 404;
  const projectData = isGone ? undefined : shared.data;
  const data = projectId ? projectData : link.data;
  /** A link the server could not be asked about, which is not the same as one that is gone. */
  const linkError = useLoadFailure(link);
  const loadError = !projectId && !isUnavailableError(linkError?.error) ? linkError : null;
  const dataTree = data && buildTree({ messages: data.messages });
  const messagesTree = dataTree?.length === 0 ? null : (dataTree ?? null);

  const [langcode, setLangcode] = useRecoilState(store.lang);

  const forkShare = useForkSharedConvoMutation({
    onSuccess: (forkData) => {
      navigate(`/c/${forkData.conversation.conversationId}`);
    },
    onError: (error) => {
      const status = getResponseStatus(error);
      /** A 401 means the viewer isn't authenticated; the request interceptor
       *  routes them through login (with a redirect back to this share), so a
       *  generic error toast would be misleading noise before the redirect. */
      if (status === 401) {
        return;
      }
      if (status === 404 && projectId) {
        void refetch();
        return;
      }
      /** A 409 means the owner republished the link between the load and the
       *  request, so the payload this fork was aimed at no longer exists. Pull
       *  the current version in so a retry continues what is on screen. */
      if (status === 409) {
        void refetch();
        showToast({
          message: localize(
            projectId ? 'com_ui_project_chat_changed' : 'com_ui_shared_link_updated',
          ),
          status: 'warning',
        });
        return;
      }
      showToast({
        message:
          status === 429
            ? localize('com_ui_fork_error_rate_limit')
            : localize('com_ui_continue_chat_error'),
        status: 'error',
      });
    },
  });

  /** Resolve the index, within the shared payload, of the message at the tip of
   *  the branch the viewer currently has active (default or manually navigated),
   *  so the fork continues that exact branch instead of the newest sibling.
   *  Mirrors the share tree's sibling selection, which is keyed by parent id with
   *  the root on SHARED_CONVO_KEY. An index is sent (not id or createdAt) because
   *  shared ids are re-anonymized per request and createdAt can collide, while
   *  the payload order is stable across requests. */
  const getActiveTargetIndex = useCallback(() => {
    const messages = data?.messages;
    if (messages == null || messages.length === 0) {
      return undefined;
    }
    const getSiblingIndex = (parentMessageId: string | null | undefined) =>
      jotaiStore.get(siblingIdxFamily(siblingKey(parentMessageId ?? SHARED_CONVO_KEY)));
    const tail = selectActiveBranchTail(messages, SHARED_CONVO_KEY, getSiblingIndex);
    if (tail == null) {
      return undefined;
    }
    const index = messages.findIndex((message) => message.messageId === tail.messageId);
    return index >= 0 ? index : undefined;
  }, [data?.messages, jotaiStore]);

  const { mutate: forkSharedConvo } = forkShare;
  const handleContinue = useCallback(() => {
    if (shareId == null || shareId === '') {
      return;
    }
    run(() =>
      forkSharedConvo({
        shareId,
        projectId,
        targetMessageIndex: getActiveTargetIndex(),
        shareRevision: data?.updatedAt,
      }),
    );
  }, [run, shareId, projectId, forkSharedConvo, getActiveTargetIndex, data?.updatedAt]);

  // configure document title
  const chatTitleInTab = useRecoilValue(store.chatTitleInTab);
  let docTitle = '';
  if (!chatTitleInTab) {
    docTitle = config?.appTitle || DEFAULT_APP_TITLE;
  } else if (config?.appTitle != null && data?.title != null) {
    docTitle = `${data.title} | ${config.appTitle}`;
  } else {
    docTitle = data?.title ?? config?.appTitle ?? document.title;
  }

  useDocumentTitle(docTitle);

  let unavailable: TranslationKeys = 'com_ui_shared_link_not_found';
  if (projectId) {
    unavailable =
      shared.isError && !isGone ? 'com_ui_project_chat_open_error' : 'com_ui_project_chat_gone';
  }

  const locale =
    langcode ||
    (typeof navigator !== 'undefined'
      ? navigator.language || navigator.languages?.[0] || 'en-US'
      : 'en-US');

  /** Members read the chat as of its last update. */
  const date = projectId ? data?.updatedAt : data?.createdAt;
  const formattedDate =
    date != null
      ? new Date(date).toLocaleDateString(locale, {
          month: 'long',
          day: 'numeric',
          year: 'numeric',
        })
      : null;

  const handleThemeChange = useCallback(
    (value: string) => {
      setTheme(value);
    },
    [setTheme],
  );

  const handleLangChange = useCallback(
    (value: string) => {
      let userLang = value;
      if (value === 'auto') {
        userLang =
          (typeof navigator !== 'undefined'
            ? navigator.language || navigator.languages?.[0]
            : null) ?? 'en-US';
      }

      setLangcode(userLang);
      Cookies.set('lang', userLang, { expires: 365 });
    },
    [setLangcode],
  );

  const back = projectId ? (
    <Button asChild variant="ghost" size="sm">
      <Link to={projectPath(projectId)}>
        <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
        {localize('com_ui_project_chat_back')}
      </Link>
    </Button>
  ) : null;
  let byline: string | undefined;
  if (projectId && projectData) {
    byline = projectData.mine
      ? localize('com_ui_project_chat_by_you')
      : formatSharedBy(localize, projectData.author);
  }

  let content: JSX.Element;
  if (loadError != null) {
    /* Ahead of the loading state, which a retry would otherwise put in its place. */
    content = (
      <div className="flex h-screen flex-col items-center justify-center">
        <LoadError
          title={localize('com_ui_shared_link_load_error')}
          failure={loadError}
          className="h-auto min-h-0"
        />
      </div>
    );
  } else if (!isAuthReady || isLoading || configLoading) {
    content = (
      <div
        role="status"
        aria-label={localize('com_ui_loading')}
        className="flex h-screen items-center justify-center"
      >
        <Spinner className="" />
      </div>
    );
  } else if (data && messagesTree && messagesTree.length !== 0) {
    content = (
      <>
        <ShareHeader
          title={data.title || (projectId ? localize('com_ui_untitled') : data.title)}
          back={back}
          byline={byline}
          formattedDate={formattedDate}
          theme={theme}
          langcode={langcode}
          onThemeChange={handleThemeChange}
          onLangChange={handleLangChange}
          settingsLabel={localize('com_nav_settings')}
          continueLabel={localize(
            projectId ? 'com_ui_project_chat_continue' : 'com_ui_continue_chat',
          )}
          langfuseSessionLabel={localize('com_ui_langfuse_view_session')}
          langfuseSessionUrl={data.langfuseSessionUrl}
          onContinue={handleContinue}
          isContinuing={forkShare.isLoading}
          analyticsConfigured={
            hasAnalyticsGtmId(config?.analyticsGtmId) &&
            config?.interface?.analyticsConsent !== false
          }
        />
        <ShareMessagesProvider messages={data.messages}>
          <MessagesView messagesTree={messagesTree} conversationId={SHARED_CONVO_KEY} />
        </ShareMessagesProvider>
      </>
    );
  } else {
    content = (
      <SharedLinkUnavailable
        message={localize(unavailable)}
        back={back}
        retryLabel={localize('com_ui_retry')}
        isRetrying={isFetching}
        onRetry={() => void refetch()}
      />
    );
  }

  const footer = (
    <div className="from-presentation pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-40% to-transparent">
      <Footer
        startupConfig={config ?? null}
        className="text-text-secondary pointer-events-auto relative mx-auto flex max-w-7xl flex-wrap items-center justify-center gap-2 px-3 pt-6 pb-4 text-center text-xs"
      />
    </div>
  );

  const mainContent = (
    <div className="bg-presentation relative flex h-full w-full flex-1 flex-col items-stretch overflow-hidden pt-0">
      <div className="text-text-primary relative flex h-full min-h-0 flex-col" role="presentation">
        {content}
        {footer}
        <AnalyticsConsent
          gtmId={config?.analyticsGtmId}
          consentRequired={config?.interface?.analyticsConsent !== false}
        />
      </div>
    </div>
  );

  const artifactsContainer =
    data && data.messages ? (
      <ShareArtifactsContainer
        messages={data.messages}
        conversationId={data.conversationId}
        mainContent={mainContent}
      />
    ) : (
      mainContent
    );

  return (
    <CodeHighlightThrottleContext.Provider
      value={normalizeCodeHighlightThrottleMs(config?.interface?.codeHighlightThrottleMs)}
    >
      <ShareContext.Provider
        value={{
          isSharedConvo: true,
          shareId,
          projectId,
          hasConfiguredSender: data?.hasConfiguredSender,
        }}
      >
        <AppChatSurface>
          {/* Around the dialog as well, since what a subagent made can be opened from there. */}
          <ArtifactReader
            key={shareId}
            shareId={shareId ?? ''}
            app={config?.appTitle || DEFAULT_APP_TITLE}
          >
            <div className="bg-presentation relative flex h-screen w-full overflow-hidden">
              <main className="bg-presentation relative flex w-full grow overflow-hidden">
                {artifactsContainer}
              </main>
            </div>
            <SharedSubagentActivityDialog
              shareId={shareId}
              messages={data?.messages}
              selected={subagentSelection}
              setSelected={setSubagentSelection}
            />
          </ArtifactReader>
        </AppChatSurface>
      </ShareContext.Provider>
    </CodeHighlightThrottleContext.Provider>
  );
}

export function SharedLinkUnavailable({
  message,
  retryLabel,
  isRetrying,
  onRetry,
  back,
}: {
  message: string;
  retryLabel: string;
  isRetrying: boolean;
  onRetry: () => void;
  back?: ReactNode;
}) {
  return (
    <div className="flex h-screen flex-col items-center justify-center gap-4 px-4 text-center">
      <p>{message}</p>
      <Button type="button" variant="outline" onClick={onRetry} disabled={isRetrying}>
        {isRetrying ? (
          <Spinner className="size-4" />
        ) : (
          <RefreshCw className="size-4" aria-hidden="true" />
        )}
        {retryLabel}
      </Button>
      {back}
    </div>
  );
}

function ShareTitle({ title }: { title?: string }) {
  if (title == null || title === '') {
    return null;
  }

  return (
    <TooltipAnchor
      description={title}
      side="bottom"
      tabIndex={0}
      className="block max-w-full min-w-0 cursor-default"
      render={
        <h1
          data-testid="share-title"
          className="text-text-primary focus-visible:ring-text-primary cursor-default truncate text-2xl font-semibold focus-visible:ring-2 focus-visible:outline-hidden md:text-4xl"
        >
          {title}
        </h1>
      }
    />
  );
}

interface ShareHeaderProps {
  title?: string;
  /** The way back, for a chat that was opened from inside the app. */
  back?: ReactNode;
  /** Who shared it, where the reader knows them. */
  byline?: string;
  formattedDate: string | null;
  theme: string;
  langcode: string;
  settingsLabel: string;
  continueLabel: string;
  langfuseSessionLabel: string;
  langfuseSessionUrl?: string;
  isContinuing: boolean;
  onContinue: () => void;
  onThemeChange: (value: string) => void;
  onLangChange: (value: string) => void;
  /** Whether the link's deployment set `ANALYTICS_GTM_ID`, which adds the consent toggle. */
  analyticsConfigured?: boolean;
}

export function ShareHeader({
  title,
  back,
  byline,
  formattedDate,
  theme,
  langcode,
  settingsLabel,
  continueLabel,
  langfuseSessionLabel,
  langfuseSessionUrl,
  isContinuing,
  onContinue,
  onThemeChange,
  onLangChange,
  analyticsConfigured = false,
}: ShareHeaderProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsContent, setSettingsContent] = useState<HTMLDivElement | null>(null);
  const isDesktop = useMediaQuery('(min-width: 48rem)');

  const handleDialogOutside = useCallback((event: Event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-dialog-ignore="true"], .popover-ui')) {
      event.preventDefault();
    }
  }, []);

  return (
    <section className="mx-auto w-full px-2 pt-4 pb-3 md:px-5 md:pt-6 md:pb-4">
      <div className="border-border-light bg-surface-secondary relative mx-auto flex w-full max-w-7xl flex-col gap-3 rounded-2xl border px-4 py-4 shadow-xl md:gap-4 md:rounded-3xl md:px-6 md:py-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 flex-1 space-y-1.5 md:space-y-2">
            {back && <div className="-ms-3">{back}</div>}
            <ShareTitle title={title} />
            {byline && (
              <p dir="auto" className="text-text-secondary text-sm wrap-anywhere">
                {byline}
              </p>
            )}
            {formattedDate && (
              <div className="text-text-secondary flex items-center gap-2 text-sm">
                <CalendarDays className="size-4" aria-hidden="true" />
                <span>{formattedDate}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 md:shrink-0 md:flex-nowrap md:self-start">
            {langfuseSessionUrl && (
              <Button
                asChild
                variant="outline"
                shape="round"
                className="h-auto min-h-10 max-w-full text-center whitespace-normal md:whitespace-nowrap"
              >
                <a href={langfuseSessionUrl} target="_blank" rel="noopener noreferrer">
                  <span>{langfuseSessionLabel}</span>
                  <ExternalLink className="size-4 shrink-0" aria-hidden="true" />
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="submit"
              onClick={onContinue}
              disabled={isContinuing}
              shape="round"
              className="h-auto min-h-10 max-w-full text-center whitespace-normal md:whitespace-nowrap"
            >
              {isContinuing ? (
                <Spinner className="size-4 shrink-0" />
              ) : (
                <MessageSquarePlus className="size-4 shrink-0" aria-hidden="true" />
              )}
              <span>{continueLabel}</span>
            </Button>
            <OGDialog open={settingsOpen} onOpenChange={setSettingsOpen}>
              <OGDialogTrigger asChild>
                <Button
                  size={isDesktop ? 'default' : 'icon'}
                  type="button"
                  variant="outline"
                  shape="round"
                  aria-label={settingsLabel}
                  className="shrink-0"
                >
                  <Settings className="size-4 shrink-0" aria-hidden="true" />
                  {isDesktop && <span>{settingsLabel}</span>}
                </Button>
              </OGDialogTrigger>
              <OGDialogContent
                ref={setSettingsContent}
                className="w-11/12 max-w-lg overflow-y-visible"
                showCloseButton={true}
                onPointerDownOutside={handleDialogOutside}
                onInteractOutside={handleDialogOutside}
              >
                <OGDialogHeader className="text-start">
                  <OGDialogTitle>{settingsLabel}</OGDialogTitle>
                </OGDialogHeader>
                <div className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto pt-2 text-sm">
                  <ThemeSelector
                    theme={theme}
                    onChange={onThemeChange}
                    portalElement={settingsContent}
                    popoverClassName="z-[150]"
                  />
                  <Separator orientation="horizontal" />
                  <LangSelector
                    langcode={langcode}
                    onChange={onLangChange}
                    portalElement={settingsContent}
                    popoverClassName="z-[150]"
                  />
                  {analyticsConfigured && (
                    <>
                      <Separator orientation="horizontal" />
                      <AnalyticsConsentToggle />
                    </>
                  )}
                </div>
              </OGDialogContent>
            </OGDialog>
          </div>
        </div>
      </div>
    </section>
  );
}

export default memo(SharedView);
