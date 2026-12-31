import { memo, useEffect, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { useForm } from 'react-hook-form';
import { Constants } from 'librechat-data-provider';
import { useParams, useSearchParams } from 'react-router-dom';
import { HeldSend, ChatScreen, QueuedTurnPortalProvider } from '@librechat/chat/components';
import {
  submissionByIndex,
  useBranchRecall,
  ChatSessionProvider,
  LiveAskPausesContext,
  useDrawnAskPauses,
  useScrollbarGutterSeed,
  useChatSessionMessages,
  ComposerRestoreProvider,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { TChatProject, TSubmission } from 'librechat-data-provider';
import type { ChatFormValues } from '~/common';
import { AddedChatContext, ChatFormProvider, useChatContext, useFileMapContext } from '~/Providers';
import { AgentsMapContext, useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { ComposerPreferencesContext } from '~/Providers/ComposerPreferencesContext';
import Footer, { useLandingFooter, useConfiguredFooter } from './Footer';
import { FIXED_RUN_PARAM } from '~/components/Automations/fixed/route';
import { ConversationFilesProvider } from '~/Providers/MediaContext';
import useHandsFreeSetting from '~/hooks/Input/useHandsFreeSetting';
import FixedRunReview from '~/components/Automations/fixed/Review';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import ApprovalProvider from './Messages/Content/ApprovalContext';
import { preloadMessages, renderMessages } from './Messages/load';
import ConversationStarters from './Input/ConversationStarters';
import ProjectBadge from '~/components/Projects/ProjectBadge';
import { OwnerTextProvider } from './Messages/PrivateText';
import { TargetContext } from '~/Providers/TargetContext';
import useScheduledAnswer from '~/hooks/Chat/scheduled';
import useWithoutUnderWay from '~/hooks/Chat/underWay';
import { joinFailures } from '~/hooks/useLoadFailure';
import PlaygroundHost from './Playground/Host';
import { branchMemory } from '~/utils/branch';
import useTarget from '~/hooks/Chat/target';
import { useAddedResponse } from '~/hooks';
import Presentation from './Presentation';
import WelcomeBackdrop from './Backdrop';
import ChatForm from './Input/ChatForm';
import { TraceSurface } from './Trace';
import Lia from '~/components/Lia';
import Watching from './Watching';
import AskHost from './AskHost';
import Landing from './Landing';
import Header from './Header';
import store from '~/store';

type ChatViewProps = {
  index?: number;
  project?: TChatProject;
  /** The route is loading another conversation, or failed to. */
  routePending?: boolean;
  historyReady?: boolean;
};

/**
 * The generic disclaimer and the policy links are the welcome screen's, where the deployment
 * places them; a deployment's own footer stays with the conversation that always showed it.
 */
function renderFooter(placement: 'full' | 'composer' | 'band') {
  if (placement === 'band') {
    return <Footer configuredOnly />;
  }
  if (placement === 'composer') {
    return (
      <Footer className="text-text-muted hidden flex-wrap items-center justify-center gap-2 px-2 pb-2 text-center text-xs sm:flex" />
    );
  }
  return <Footer />;
}

function warmMessages() {
  preloadMessages().catch(() => undefined);
}

/** On its own, so that what it reads does not draw the pane again. */
const ScheduledAnswer = memo(function ScheduledAnswer({
  conversationId,
  isSubmitting,
}: Pick<ChatViewScreenProps, 'conversationId' | 'isSubmitting'>) {
  useScheduledAnswer(conversationId, isSubmitting);
  return null;
});

type ChatViewScreenProps = Required<Pick<ChatViewProps, 'index' | 'routePending'>> &
  Pick<ChatViewProps, 'project'> & {
    conversationId?: string;
    fileMap: ReturnType<typeof useFileMapContext>;
    isSubmitting: boolean;
    enterToSend: boolean;
    autoSendText: number;
    speechSettingsInitialized: boolean;
    centerFormOnLanding: boolean;
    landingFooter: ReturnType<typeof useLandingFooter>;
    configuredFooter: ReturnType<typeof useConfiguredFooter>;
    submission: TSubmission | null;
  };

/**
 * The pane's screen, which is what the session's messages are drawn in. It subscribes to them
 * itself and is the one thing under the pane's providers that does, so while a reply streams it
 * re-renders with every frame and the providers around it do not.
 */
function ChatViewScreen({
  index,
  project,
  routePending,
  conversationId,
  fileMap,
  isSubmitting,
  enterToSend,
  autoSendText,
  speechSettingsInitialized,
  centerFormOnLanding,
  landingFooter,
  configuredFooter,
  submission,
}: ChatViewScreenProps) {
  const session = useChatSessionMessages(conversationId, index);
  const { isLoading, isFetching } = session;
  const messages = useWithoutUnderWay(session.messages, conversationId);
  const pauses = useDrawnAskPauses(messages);
  useBranchRecall({
    conversationId,
    messages,
    fileMap,
    isFetching,
    isSubmitting,
    memory: branchMemory,
  });
  return (
    <LiveAskPausesContext.Provider value={pauses}>
      <ChatScreen
        index={index}
        conversationId={conversationId}
        messages={messages}
        fileMap={fileMap}
        isLoading={isLoading}
        project={project}
        landingFooter={landingFooter}
        configuredFooter={configuredFooter}
        renderHeader={({ parentConversationId, readOnly }) => (
          <Header parentConversationId={parentConversationId} readOnly={readOnly} />
        )}
        renderBadge={(projectId) => <ProjectBadge projectId={projectId} />}
        renderMessages={renderMessages}
        landing={<Landing centerFormOnLanding={centerFormOnLanding} />}
        renderColumn={(column, { isLanding }) => (
          <OwnerTextProvider
            messages={messages}
            conversationId={conversationId}
            isSubmitting={isSubmitting}
          >
            {/* The welcome screen only, behind its column: a theme's backdrop covers the
                greeting and the composer together and goes with them on the first message. It
                paints nothing unless the theme asks and the build registers one. */}
            {isLanding && <WelcomeBackdrop />}
            <ConversationFilesProvider messages={messages}>{column}</ConversationFilesProvider>
          </OwnerTextProvider>
        )}
        starters={<ConversationStarters />}
        renderComposer={({ isLanding, footerBelow, project: composerProject, placeholder }) => (
          /* Typing a first message is the cue that the list is next. */
          <div className="contents" onFocusCapture={warmMessages}>
            {!isLanding && <Watching conversationId={conversationId} isSubmitting={isSubmitting} />}
            {isLanding && <HeldSend conversationId={conversationId} index={index} />}
            <ChatForm
              index={index}
              routePending={routePending}
              placeholder={placeholder}
              project={composerProject}
              isLandingPage={isLanding}
              enterToSend={enterToSend}
              autoSendText={autoSendText}
              speechSettingsInitialized={speechSettingsInitialized}
              footerBelow={footerBelow}
              centerFormOnLanding={centerFormOnLanding}
            />
          </div>
        )}
        renderFooter={renderFooter}
        renderMascot={(bandRef, landing) => (
          <Lia bandRef={bandRef} landing={landing} submission={submission} />
        )}
      />
    </LiveAskPausesContext.Provider>
  );
}

function ChatViewPane({
  index = 0,
  project,
  routePending = false,
  conversationId,
}: ChatViewProps & {
  conversationId?: string;
}) {
  const rootSubmission = useAtomValue(submissionByIndex(index));
  const { saveDrafts } = useChatSettings();
  const enterToSend = useRecoilValue(store.enterToSend);
  const autoSendText = useRecoilValue(store.autoSendText);
  const modularChat = useRecoilValue(store.modularChat);
  const speechSettingsInitialized = useRecoilValue(store.speechSettingsInitialized);
  const centerFormOnLanding = useRecoilValue(store.centerFormOnLanding);
  const speechToText = useRecoilValue(store.speechToText);
  const textToSpeech = useRecoilValue(store.textToSpeech);
  const automaticPlayback = useRecoilValue(store.automaticPlayback);
  const { enabled, missing } = useHandsFreeSetting();
  const handsFree = enabled && missing.length === 0;
  const maximizeChatSpace = useRecoilValue(store.maximizeChatSpace);
  const slashCommand = useRecoilValue(store.slashCommand);
  const atCommand = useRecoilValue(store.atCommand);
  const pendingAction = useAtomValue(
    pendingApprovalActionFamily(conversationId ?? Constants.NEW_CONVO),
  );

  /** A routed conversation shows its messages as soon as they arrive, so the list's code
   *  loads alongside them instead of after. */
  const routedConversation = conversationId != null && conversationId !== Constants.NEW_CONVO;
  useEffect(() => {
    if (routedConversation) {
      preloadMessages().catch(() => undefined);
    }
  }, [routedConversation]);

  /** The welcome screen reserves the message column's scrollbar band before any
   *  column exists to measure it (see the column classes in `ChatPane`). */
  useScrollbarGutterSeed();

  /** A conversation carries a footer only for configured content, and the
   *  composer's clearance has to account for the bar when it does, including
   *  before the config answers, so a cold load does not jump. */
  const configuredFooter = useConfiguredFooter();
  const landingFooter = useLandingFooter();

  const methods = useForm<ChatFormValues>({
    defaultValues: { text: '' },
  });
  const composerPreferences = useMemo(
    () => ({
      enterToSend,
      autoSendText,
      speechSettingsInitialized,
      modularChat,
      speechToText,
      textToSpeech,
      automaticPlayback,
      handsFree,
      maximizeChatSpace,
      slashCommand,
      atCommand,
    }),
    [
      enterToSend,
      autoSendText,
      speechSettingsInitialized,
      modularChat,
      speechToText,
      textToSpeech,
      automaticPlayback,
      handsFree,
      maximizeChatSpace,
      slashCommand,
      atCommand,
    ],
  );

  const fileMap = useFileMapContext();
  const chat = useChatContext();
  const target = useTarget(chat.conversation, chat.setConversation);
  const agentsMap = useAgentsMapContext();
  const selectedAgents = useMemo(() => {
    const agent = target.agent;
    if (!agent) {
      return agentsMap;
    }
    // Keep chat metadata already authorized by the catalog, such as the agent's skill scope.
    return { ...agentsMap, [agent.id]: { ...agentsMap?.[agent.id], ...agent } };
  }, [agentsMap, target.agent]);
  const addedChatHelpers = useAddedResponse();
  const addedTarget = useTarget(addedChatHelpers.conversation, addedChatHelpers.setConversation);
  const readiness = useMemo(
    () => ({
      ready: target.ready && (addedChatHelpers.conversation == null || addedTarget.ready),
      pending: target.pending || (addedChatHelpers.conversation != null && addedTarget.pending),
      failed: target.failed || (addedChatHelpers.conversation != null && addedTarget.failed),
      denied: target.denied || (addedChatHelpers.conversation != null && addedTarget.denied),
      missing: target.missing || (addedChatHelpers.conversation != null && addedTarget.missing),
      failure: joinFailures(
        target.failure,
        addedChatHelpers.conversation != null ? addedTarget.failure : null,
      ),
      retry: () => {
        target.retry();
        if (addedChatHelpers.conversation) addedTarget.retry();
      },
      selected: target,
    }),
    [target, addedTarget, addedChatHelpers.conversation],
  );

  return (
    <TargetContext.Provider value={readiness}>
      <AgentsMapContext.Provider value={selectedAgents}>
        <AskHost saveDrafts={saveDrafts}>
          <ChatFormProvider {...methods}>
            <ComposerRestoreProvider>
              <QueuedTurnPortalProvider>
                <AddedChatContext.Provider value={addedChatHelpers}>
                  <ApprovalProvider pendingAction={pendingAction}>
                    <ComposerPreferencesContext.Provider value={composerPreferences}>
                      <Presentation routePending={routePending}>
                        <ScheduledAnswer
                          conversationId={conversationId}
                          isSubmitting={chat.isSubmitting}
                        />
                        <TraceSurface conversationId={conversationId}>
                          <ChatViewScreen
                            index={index}
                            project={project}
                            routePending={routePending}
                            conversationId={conversationId}
                            fileMap={fileMap}
                            isSubmitting={chat.isSubmitting}
                            enterToSend={enterToSend}
                            autoSendText={autoSendText}
                            speechSettingsInitialized={speechSettingsInitialized}
                            centerFormOnLanding={centerFormOnLanding}
                            landingFooter={landingFooter}
                            configuredFooter={configuredFooter}
                            submission={rootSubmission}
                          />
                        </TraceSurface>
                      </Presentation>
                    </ComposerPreferencesContext.Provider>
                  </ApprovalProvider>
                </AddedChatContext.Provider>
              </QueuedTurnPortalProvider>
            </ComposerRestoreProvider>
          </ChatFormProvider>
        </AskHost>
      </AgentsMapContext.Provider>
    </TargetContext.Provider>
  );
}

function ChatView(props: ChatViewProps) {
  const { index = 0, historyReady = true } = props;
  const { conversationId } = useParams();
  const [params] = useSearchParams();

  return (
    <ChatSessionProvider index={index} conversationId={conversationId} historyReady={historyReady}>
      <PlaygroundHost conversationId={conversationId}>
        <ChatViewPane {...props} conversationId={conversationId} />
      </PlaygroundHost>
      {index === 0 && params.has(FIXED_RUN_PARAM) && (
        <FixedRunReview conversationId={conversationId} pending={props.routePending} />
      )}
    </ChatSessionProvider>
  );
}

export default memo(ChatView);
