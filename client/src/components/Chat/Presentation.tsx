import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { EModelEndpoint } from 'librechat-data-provider';
import { useRecoilValue, useSetRecoilState, useResetRecoilState } from 'recoil';
import {
  sideChatAtom,
  sideChatDraftTakenAtom,
  SIDE_CHAT_PANE,
  sideChatBesideAtom,
  sideChatRequestAtom,
  useIsSubmitting,
  activeRunFamily,
  activeSubagentPanel,
  SideChatHostProvider,
  PlaygroundGapProvider,
  ParentSubagentsProvider,
  PlaygroundEditingContext,
} from '@librechat/chat/react';
import type { ActiveSubagentPanel, SideChat } from '@librechat/chat/react';
import {
  ExhibitSlotContext,
  draftAtom,
  exhibitAtom,
  openExhibitAtom,
  showExhibitVersionAtom,
} from '~/components/Exhibit/state';
import useArtifactsRegistryLifetime from '~/hooks/Artifacts/useArtifactsRegistryLifetime';
import { useSessionSubagentSelection } from '~/components/Chat/Session/foreground';
import { MessageSurfaceContext } from '~/components/Chat/Messages/ui/surface';
import useArtifactsLiveReply from '~/hooks/Artifacts/useArtifactsLiveReply';
import DragDropWrapper from '~/components/Chat/Input/Files/DragDropWrapper';
import UndockedArtifacts from '~/components/Artifacts/UndockedArtifacts';
import { useLatestMessageId } from '~/hooks/Messages/useLatestMessage';
import { PublicLinksContext } from '~/components/Exhibit/public/offer';
import { BranchContext, useBranch, reviewAtom } from './Work/state';
import { appSideChatHost } from '~/Providers/SideChatHostContext';
import { artifactsUndocked } from '~/components/Artifacts/state';
import { EditorProvider, ArtifactsProvider } from '~/Providers';
import { ARTIFACTS_SHEET_MAX_WIDTH } from '~/utils/breakpoints';
import { SessionRailLayout } from '~/components/Chat/Session';
import useScaledMaxWidth from '~/hooks/useScaledMaxWidth';
import { SidePanelGroup } from '~/components/SidePanel';
import AppChatSurface from '~/components/Chat/Surface';
import { useGetStartupConfig } from '~/data-provider';
import useStageText from '~/hooks/Input/useStageText';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import { migrateStoredFileDeletions } from '~/utils';
import { OfferFix } from './Work/Suggestion';
import store from '~/store';

const Review = lazyWithRecovery(() => import('./Work/Review'));
const Artifacts = lazyWithRecovery(() => import('~/components/Artifacts/Artifacts'));
const ExhibitPanel = lazyWithRecovery(() => import('~/components/Exhibit/Panel'));
const ExhibitDraft = lazyWithRecovery(() => import('~/components/Exhibit/Draft'));
/** The panel draws message rows, so the app's message hosts load with it. */
const SubagentThreadPanel = lazyWithRecovery(() =>
  Promise.all([
    import('@librechat/chat/components').then((module) => module.loadSubagentThreadPanel()),
    import('~/components/Chat/Messages/hosts'),
  ]).then(([panel]) => panel),
);

const SideChatPanel = lazyWithRecovery(() =>
  Promise.all([
    import('@librechat/chat/components').then((module) => module.loadSideChatPanel()),
    import('~/components/Chat/Messages/hosts'),
  ]).then(([panel]) => panel),
);

function SessionSubagentPanel({
  selection,
  latestMessageId,
  isSubmitting,
}: {
  selection: ActiveSubagentPanel;
  latestMessageId: string | null;
  isSubmitting: boolean;
}) {
  const resolved = useSessionSubagentSelection(selection, latestMessageId, isSubmitting);
  return resolved == null ? null : <SubagentThreadPanel selection={resolved} />;
}

export default function Presentation({
  children,
  routePending = false,
}: {
  children: React.ReactNode;
  routePending?: boolean;
}) {
  const artifacts = useRecoilValue(store.artifactsState);
  const artifactsVisibility = useRecoilValue(store.artifactsVisibility);
  // Render-gating the panel on `currentArtifactId != null` (in addition
  // to visibility + non-empty artifacts) means the side panel only opens
  // when *something* is actively focused. Conversation navigation
  // resets `currentArtifactId` to null, so the panel stays closed when
  // a user revisits an old conversation full of artifacts. New artifacts
  // arriving via SSE auto-focus through `ToolArtifactCard` (gated on its
  // response generating) and, for an authored `:::artifact`, `ArtifactButton`
  // (gated on the live reply recorded below), restoring the legacy streaming UX.
  const currentArtifactId = useRecoilValue(store.currentArtifactId);
  const conversationId = useRecoilValue(store.conversationIdByIndex(0));
  const conversationEndpoint = useRecoilValue(store.effectiveEndpointByIndex(0));
  const conversationAgentId = useRecoilValue(store.conversationAgentIdByIndex(0));
  const isSubmitting = useIsSubmitting(0);
  const isUndocked = useAtomValue(artifactsUndocked);
  const selectedSubagent = useAtomValue(activeSubagentPanel);
  const setSelectedSubagent = useSetAtom(activeSubagentPanel);
  const resetSelectedSubagent = useCallback(() => setSelectedSubagent(null), [setSelectedSubagent]);
  const sideChat = useAtomValue(sideChatAtom);
  const isSideChatSubmitting = useIsSubmitting(SIDE_CHAT_PANE);
  const setSideChat = useSetAtom(sideChatAtom);
  const takeSideChatDraft = useSetAtom(sideChatDraftTakenAtom);
  const closeSideChat = useCallback(
    () => setSideChat((current) => (current === sideChat ? null : current)),
    [setSideChat, sideChat],
  );
  const takeSideChatText = useCallback(
    (expected: SideChat) =>
      setSideChat((current) =>
        current === expected ? { conversation: current.conversation } : current,
      ),
    [setSideChat],
  );
  const exhibit = useAtomValue(exhibitAtom);
  const draft = useAtomValue(draftAtom);
  const openExhibit = useSetAtom(openExhibitAtom);
  const closeExhibit = useCallback(() => openExhibit(null), [openExhibit]);
  const showExhibitVersion = useSetAtom(showExhibitVersionAtom);
  const hasAgent = conversationEndpoint === EModelEndpoint.agents && conversationAgentId != null;
  const stage = useStageText(0);
  const isSheet = useScaledMaxWidth(ARTIFACTS_SHEET_MAX_WIDTH);
  const askAgent = useCallback(
    (request: string) => {
      stage(request);
      if (isSheet) {
        /** There the panel lies over the composer. */
        closeExhibit();
      }
    },
    [stage, isSheet, closeExhibit],
  );
  const previousConversationIdRef = useRef<string | null>(null);

  const latestMessageId = useLatestMessageId(0);
  const runId = useAtomValue(activeRunFamily(0));
  useArtifactsRegistryLifetime(conversationId);
  useArtifactsLiveReply(conversationId, isSubmitting, latestMessageId, runId);

  useEffect(
    () => () =>
      setSelectedSubagent((current) => (current?.host === 'conversation' ? null : current)),
    [setSelectedSubagent],
  );

  useEffect(() => {
    const previous = previousConversationIdRef.current;
    const next = conversationId ?? null;
    previousConversationIdRef.current = next;
    if (previous != null && previous !== next) {
      setSelectedSubagent((current) => (current?.durable == null ? null : current));
      /** A side chat sits beside the conversation it was opened from, and leaves with it. */
      setSideChat(null);
    }
  }, [conversationId, setSelectedSubagent, setSideChat]);

  useEffect(() => () => setSideChat(null), [setSideChat]);
  /** Stays from one conversation to the next, and leaves with the chat: it names what a person sees. */
  useEffect(() => closeExhibit, [closeExhibit]);

  /**
   * One panel at a time: a child's activity opened after the side chat takes its place, and
   * the place of one still being fetched, which would otherwise arrive on top of it.
   */
  const withdrawSideChatRequest = useSetAtom(sideChatRequestAtom);
  useEffect(() => {
    if (selectedSubagent != null) {
      withdrawSideChatRequest(null);
      setSideChat(null);
      closeExhibit();
    }
  }, [selectedSubagent, setSideChat, closeExhibit, withdrawSideChatRequest]);

  const { data: startupConfig, isSuccess: hasStartupConfig } = useGetStartupConfig();

  useEffect(() => migrateStoredFileDeletions(), []);

  /** `index.html` gives the page the chat's canvas while it loads. From here the chat draws its own. */
  useLayoutEffect(() => document.documentElement.removeAttribute('data-chat-boot'), []);

  /* The deployment's answer about the undocked window, resolved once by the
   * host and handed to the pane. Until the config has actually answered the
   * capability is unknown, and offering the control then would both let a user
   * undock a pane the deployment forbids and take the Dock control away from
   * them when the answer arrived. */
  const canUndock = hasStartupConfig && startupConfig?.interface?.artifactUndocking !== false;
  const artifactsProviderValue = useMemo(() => ({ canUndock }), [canUndock]);

  /** A side chat needs this chat to sit beside, and the deployment's leave to open one. */
  const canSideChat = hasStartupConfig === true && startupConfig?.interface?.sideChat !== false;
  const setSideChatBeside = useSetAtom(sideChatBesideAtom);
  useEffect(() => {
    setSideChatBeside(canSideChat ? { conversationId: conversationId ?? null } : null);
    return () => setSideChatBeside(null);
  }, [canSideChat, conversationId, setSideChatBeside]);

  /**
   * One panel at a time, and the one asked for last has the slot: a side chat opened while an
   * artifact or a child's activity is showing takes their place, as each of them takes its.
   * Undocked, the artifact is in a window of its own and gives up nothing.
   */
  const resetCurrentArtifactId = useResetRecoilState(store.currentArtifactId);
  const setArtifactsVisible = useSetRecoilState(store.artifactsVisibility);
  const sideChatId = sideChat?.conversation.conversationId ?? null;
  /** Read when a side chat opens, not watched: docking an artifact later is that panel's ask. */
  const undocked = useRef(isUndocked);
  undocked.current = isUndocked;
  useEffect(() => {
    if (sideChatId == null) {
      return;
    }
    setSelectedSubagent(null);
    closeExhibit();
    if (!undocked.current) {
      resetCurrentArtifactId();
      setArtifactsVisible(false);
    }
  }, [sideChatId, setSelectedSubagent, closeExhibit, resetCurrentArtifactId, setArtifactsVisible]);

  /** The same for an artifact of the library. Keyed on which one: another version asks nothing. */
  const exhibitId = exhibit?.artifactId;
  useEffect(() => {
    if (exhibitId == null) {
      return;
    }
    setSelectedSubagent(null);
    withdrawSideChatRequest(null);
    setSideChat(null);
    if (!undocked.current) {
      resetCurrentArtifactId();
      setArtifactsVisible(false);
    }
  }, [
    exhibitId,
    setSideChat,
    setSelectedSubagent,
    setArtifactsVisible,
    resetCurrentArtifactId,
    withdrawSideChatRequest,
  ]);

  const artifactsElement = useMemo(() => {
    if (
      artifactsVisibility === true &&
      currentArtifactId != null &&
      Object.keys(artifacts ?? {}).length > 0
    ) {
      return (
        <ArtifactsProvider value={artifactsProviderValue}>
          <Suspense fallback={null}>
            <Artifacts />
          </Suspense>
        </ArtifactsProvider>
      );
    }
    return null;
  }, [artifactsVisibility, artifacts, currentArtifactId, artifactsProviderValue]);

  /* The two panels are mutually exclusive only while they compete for the same
   * slot. Undocked, the artifacts pane is in its own window and the side panel
   * is free, so a child-activity panel opened there must survive. */
  useEffect(() => {
    if (!isUndocked && artifactsElement != null && selectedSubagent != null) {
      resetSelectedSubagent();
    }
  }, [artifactsElement, isUndocked, resetSelectedSubagent, selectedSubagent]);

  /**
   * An artifact that takes the slot, or another one chosen in it, is the panel asked for last:
   * the side chat gives way, and so does one still being fetched. Keyed on the artifact shown,
   * not on the panel's every render, so an artifact that is merely updating withdraws nothing.
   */
  const artifactShown = !isUndocked && artifactsElement != null;
  useEffect(() => {
    if (artifactShown) {
      withdrawSideChatRequest(null);
      setSideChat(null);
      closeExhibit();
    }
  }, [artifactShown, currentArtifactId, setSideChat, closeExhibit, withdrawSideChatRequest]);

  const subagentElement = useMemo(() => {
    if (
      selectedSubagent == null ||
      selectedSubagent.host !== 'conversation' ||
      (selectedSubagent.durable == null && selectedSubagent.parentConversationId !== conversationId)
    ) {
      return null;
    }
    return (
      <ParentSubagentsProvider conversationId={selectedSubagent.parentConversationId} enabled>
        <Suspense fallback={null}>
          {selectedSubagent.sessionPart == null ? (
            <SubagentThreadPanel selection={selectedSubagent} />
          ) : (
            <SessionSubagentPanel
              selection={selectedSubagent}
              latestMessageId={latestMessageId}
              isSubmitting={isSubmitting}
            />
          )}
        </Suspense>
      </ParentSubagentsProvider>
    );
  }, [conversationId, selectedSubagent, latestMessageId, isSubmitting]);

  const sideChatElement = useMemo(() => {
    if (sideChat == null) {
      return null;
    }
    const { conversationId: sideConversationId, endpoint, agent_id } = sideChat.conversation;
    return (
      <SideChatHostProvider host={appSideChatHost}>
        {/* Playground mode belongs to the main conversation, not to the one beside it. */}
        <PlaygroundGapProvider value={undefined}>
          <PlaygroundEditingContext.Provider value={false}>
            {/* Children the side conversation's agent dispatches are its own, not the main one's. */}
            <ParentSubagentsProvider
              conversationId={sideConversationId ?? ''}
              enabled={endpoint === EModelEndpoint.agents && agent_id != null}
              isSubmitting={isSideChatSubmitting}
            >
              <Suspense fallback={null}>
                <SideChatPanel
                  key={sideConversationId}
                  chat={sideChat}
                  onClose={closeSideChat}
                  onHandedTextTaken={takeSideChatText}
                  onDraftTaken={takeSideChatDraft}
                />
              </Suspense>
            </ParentSubagentsProvider>
          </PlaygroundEditingContext.Provider>
        </PlaygroundGapProvider>
      </SideChatHostProvider>
    );
  }, [closeSideChat, isSideChatSubmitting, sideChat, takeSideChatDraft, takeSideChatText]);

  const exhibitElement = useMemo(() => {
    if (draft !== null) {
      return (
        <Suspense fallback={null}>
          <ExhibitDraft key={draft} onClose={closeExhibit} />
        </Suspense>
      );
    }
    return (
      exhibit && (
        <Suspense fallback={null}>
          <PublicLinksContext.Provider value={startupConfig?.exhibitsPublicLinks === true}>
            <ExhibitPanel
              key={exhibit.artifactId}
              {...exhibit}
              onShow={showExhibitVersion}
              onClose={closeExhibit}
              onAsk={hasAgent ? askAgent : undefined}
              fileLimit={startupConfig?.exhibitsFileSizeLimit}
              canMark={startupConfig?.exhibitsMarkup}
              canNote={startupConfig?.exhibitsNotes}
            />
          </PublicLinksContext.Provider>
        </Suspense>
      )
    );
  }, [draft, exhibit, showExhibitVersion, closeExhibit, hasAgent, askAgent, startupConfig]);

  /* Undocked, the pane renders into its own window: the side panel gives its
   * width back to the conversation instead of holding an empty column. */
  const branch = useBranch(conversationId ?? '', latestMessageId ?? undefined);
  const last = branch?.work.commands.at(-1);
  const review = useAtomValue(reviewAtom);
  const setReview = useSetAtom(reviewAtom);
  const visible = review != null && review.id === branch?.id && branch.work.files.length > 0;
  // A new selection takes this slot. A streaming update to the existing selection does not.
  useEffect(() => {
    setReview(null);
  }, [
    conversationId,
    selectedSubagent?.toolCallId,
    exhibitId,
    draft,
    sideChat,
    currentArtifactId,
    artifactShown,
    setReview,
  ]);
  useEffect(() => () => setReview(null), [setReview]);
  useEffect(() => {
    if (!visible && review) setReview(null);
  }, [review, visible, setReview]);
  const panelElement = visible ? (
    <Suspense fallback={null}>
      <Review
        conversationId={review.id}
        key={review.id}
        work={branch.work}
        path={review.path}
        sheet={isSheet}
      />
    </Suspense>
  ) : (
    (exhibitElement ?? (isUndocked ? null : artifactsElement) ?? subagentElement ?? sideChatElement)
  );

  return (
    <DragDropWrapper className="bg-surface-canvas relative flex w-full grow overflow-hidden">
      <AppChatSurface>
        {/* The editor buffer belongs to the pane's session, not to the window
            it happens to be in: hoisted, an undock keeps unsaved edits. */}
        <EditorProvider>
          <ParentSubagentsProvider
            conversationId={conversationId ?? ''}
            enabled={hasAgent}
            isSubmitting={isSubmitting}
          >
            {/* The session rail's own column sits past the side panel: the header's control
                draws the rail there, so the list of what is running stays put while a panel
                opens. */}
            <BranchContext.Provider value={branch}>
              <SessionRailLayout>
                <ExhibitSlotContext.Provider value>
                  <SidePanelGroup panel={panelElement}>
                    {/* A size container: the composer caps its width against this column
                    (`cqw`), so it keeps clear of the edges when the sidebar or a side panel
                    narrows the column, which a viewport unit cannot see. */}
                    <main
                      data-panel-open={panelElement != null || undefined}
                      className="pt-safe-top group/chat @container flex h-full flex-col overflow-y-auto"
                      role="main"
                    >
                      <MessageSurfaceContext.Provider value="bg-surface-canvas">
                        <OfferFix
                          id={conversationId ?? ''}
                          command={
                            !isSubmitting && !routePending && last?.messageId === latestMessageId
                              ? last
                              : undefined
                          }
                        >
                          {children}
                        </OfferFix>
                      </MessageSurfaceContext.Provider>
                    </main>
                  </SidePanelGroup>
                </ExhibitSlotContext.Provider>
              </SessionRailLayout>
            </BranchContext.Provider>
          </ParentSubagentsProvider>
          {isUndocked && artifactsElement != null && (
            <UndockedArtifacts hidden={routePending}>{artifactsElement}</UndockedArtifacts>
          )}
        </EditorProvider>
      </AppChatSurface>
    </DragDropWrapper>
  );
}
