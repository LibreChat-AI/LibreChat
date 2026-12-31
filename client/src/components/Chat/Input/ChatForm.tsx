import { memo, Fragment, useRef, useMemo, useEffect, useState, Suspense, useCallback } from 'react';
import { useRecoilValue } from 'recoil';
import { createPortal } from 'react-dom';
import { useAtom, useStore, useAtomValue } from 'jotai';
import { isInlineablePastedText } from '@librechat/chat';
import { useNavigate, useParams } from 'react-router-dom';
import { DialogLayer, ErrorCard } from '@librechat/client';
import { PastedTextDialog, composerHintId } from '@librechat/chat/components';
import {
  Constants,
  Permissions,
  PermissionTypes,
  isAgentsEndpoint,
  isRetiredEndpoint,
} from 'librechat-data-provider';
import {
  submitFromComposer,
  composerClearance,
  ComposerFrame,
  ComposerFieldPlaceholder,
} from '@librechat/chat/components';
import {
  useSteering,
  SIDE_CHAT_PANE,
  useComposerItems,
  replyTargetByConvoId,
  showStopButtonByIndex,
  useComposerRestoreHost,
  pendingRepliesByConvoId,
} from '@librechat/chat/react';
import type { TChatProject, TMessage, TConversation } from 'librechat-data-provider';
import type { SubmitComposer } from '@librechat/chat/react';
import type { QueuedMessageContext } from '@librechat/chat';
import type { SetterOrUpdater } from 'recoil';
import type { ExtendedFile, FileSetter, ConvoGenerator, TAskFunction } from '~/common';
import {
  cn,
  getModelSpec,
  hasIncompleteFiles,
  getComposerDraftId,
  getPendingDraftId,
  clearAllDrafts,
  getFilesDraftCached,
  isPastedTextFileMarked,
  isTemporaryConversation,
} from '~/utils';
import {
  useTextarea,
  useAutoSave,
  useLocalize,
  useRequiresKey,
  useHandleKeyUp,
  useQueryParams,
  useSubmitMessage,
  useFocusChatEffect,
  useCodeWorkspace,
} from '~/hooks';
import {
  useChatContext,
  useChatFormContext,
  useAddedChatContext,
  BadgeRowProvider,
} from '~/Providers';
import {
  PendingToolApprovalButton,
  PendingToolApprovalPanel,
} from '~/components/Chat/approval/Review';
import { onGreetingSettled, canClaimWelcomeFocus, isTouchFirst } from '../welcome';
import { useComposerPreferences } from '~/Providers/ComposerPreferencesContext';
import { useFileExclusionPending, useGetStartupConfig } from '~/data-provider';
import useDiscardPastedFiles from '~/hooks/Files/useDiscardPastedFiles';
import { registerQueuedPrompt } from '~/hooks/Input/queuedPrompt';
import useComposerRestore from '~/hooks/Input/useComposerRestore';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useWorkspacePlace, WorkspaceNotice } from './Workspace';
import usePastedTextEdit from '~/hooks/Files/usePastedTextEdit';
import useAskAnswerMode from '~/hooks/Input/useAskAnswerMode';
import useReturnedDraft from '~/hooks/Input/useReturnedDraft';
import useKeptPauseText from '~/hooks/Input/useKeptPauseText';
import useProjectNotice from '~/hooks/Input/useProjectNotice';
import { useTargetContext } from '~/Providers/TargetContext';
import useAttachTarget from '~/hooks/Input/useAttachTarget';
import { handedComposerFilesFamily } from '~/store/handoff';
import { chatDirectionAtom } from '~/store/chatDirection';
import { DraftField, DraftHints } from './Composer/Draft';
import UpdateComposer from '~/components/Update/Composer';
import store, { ephemeralAgentByConvoId } from '~/store';
import { sessionWorkspaceSlot } from '../Session/state';
import { activePlayground } from '../Playground/state';
import ProjectLandingChip from '../ProjectLandingChip';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import useDictation from '~/hooks/Input/useDictation';
import useHandsFree from '~/hooks/Input/useHandsFree';
import { retryAction } from '~/hooks/useLoadFailure';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import PlaygroundChip from '../Playground/Bar';
import { useWorkWriter } from '../Work/quote';
import TextareaHeader from './TextareaHeader';
import { composerTextareaId } from '~/common';
import Selection from './Composer/Selection';
import AutoPlayAudio from './AutoPlayAudio';
import Actions from './Composer/Actions';
import SignIn from './Composer/SignIn';
import Queue from './Composer/Queue';
import Tray from './Composer/Tray';
import Bar from './Composer/Bar';

/**
 * The composer's popovers, dialogs and code-workspace controls render nothing until a trigger
 * (`/`, `@`, `+`, an ask, an approval, a workspace), so they load after the chat has painted
 * instead of with it. Each sits under a null Suspense fallback: it shows nothing either way.
 */
const AskUserQuestionPopover = lazyWithRecovery(() => import('./AskUserQuestionPopover'));
const CodeWorkspaceMenu = lazyWithRecovery(() => import('./CodeWorkspaceMenu'));
const CodeApprovalMenu = lazyWithRecovery(() => import('./CodeApprovalMenu'));
const PromptsCommand = lazyWithRecovery(() => import('./PromptsCommand'));
const SkillsCommand = lazyWithRecovery(() => import('./SkillsCommand'));
const ToolDialogs = lazyWithRecovery(() => import('./ToolDialogs'));
const Mention = lazyWithRecovery(() => import('./Mention'));

/** Why the composer cannot send to the chat's model or agent, as the sentence it shows. */
function targetFailureKey({ denied, missing }: { denied: boolean; missing: boolean }) {
  if (denied) {
    return 'com_error_agent_access';
  }
  if (missing) {
    return 'com_error_agent_not_found';
  }
  return 'com_ui_chat_target_failed';
}

interface ChatFormProps {
  index: number;
  placeholder?: string;
  project?: TChatProject;
  /** The host is reconciling the requested route with its conversation record. */
  routePending: boolean;
  /** Owned by ChatView: which layout the composer sits in — the welcome screen
   *  floats or bottoms it out, a conversation ends the page with it. */
  isLandingPage: boolean;
  /** Owned by the host: the persisted preference for whether Enter sends the
   *  message (vs. queues a newline). The composer only consumes it. */
  enterToSend: boolean;
  /** Owned by the host: the Auto Send Text preference dictation consumes. */
  autoSendText: number;
  /** Owned by the host: whether the shell has loaded the speech settings yet;
   *  dictation stays off until it has. */
  speechSettingsInitialized: boolean;
  /** Owned by the host: the app-level preference for where the welcome-screen
   *  composer sits. The chat feature only consumes it. */
  centerFormOnLanding: boolean;
  /** Owned by the host: the Speech to Text preference; shows the dictation control. */
  speechToText: boolean;
  /** Owned by the host: the Text to Speech preference; with automatic playback, reads replies aloud. */
  textToSpeech: boolean;
  /** Owned by the host: the Automatic Playback preference. */
  automaticPlayback: boolean;
  /** Owned by the host: hands-free conversation is on, with every setting it needs. */
  handsFree: boolean;
  /** Owned by the host: the Maximize Chat Space preference; widens the composer. */
  maximizeChatSpace: boolean;
  /** Owned by the host: the `/` prompts command preference. */
  slashCommand: boolean;
  /** Owned by the host: the `@` mentions command preference. */
  atCommand: boolean;
  /** Owned by ChatView: whether a footer bar renders under this band. It is an
   *  absolutely positioned bar in a zero-height wrapper, so the clearance here
   *  is the only thing keeping it off the composer. True on the welcome screen,
   *  which always carries one, and in a conversation whose deployment
   *  configured footer content of its own. */
  footerBelow: boolean;
  /** From ChatContext: individual values so memo can compare them */
  files: Map<string, ExtendedFile>;
  setFiles: FileSetter;
  conversation: TConversation | null;
  setConversation: SetterOrUpdater<TConversation | null>;
  isSubmitting: boolean;
  setFilesLoading: React.Dispatch<React.SetStateAction<boolean>>;
  newConversation: ConvoGenerator;
  handleStopGenerating: (e: React.MouseEvent<HTMLButtonElement>) => void;
  stopGenerating: () => void;
  /** From ChatContext: the chat stops a reply whether or not its generation has been named. */
  stopsUnnamed: boolean;
  /** From ChatContext: the chat takes the composer's during-run actions though not main chat. */
  steers: boolean;
  /** From ChatContext: the chat changes its conversation's model in place though not main chat. */
  retargets: boolean;
}

const ChatForm = memo(function ChatForm({
  index,
  placeholder,
  project,
  routePending,
  isLandingPage,
  enterToSend,
  autoSendText,
  speechSettingsInitialized,
  footerBelow,
  centerFormOnLanding,
  speechToText,
  textToSpeech,
  automaticPlayback,
  handsFree,
  maximizeChatSpace,
  slashCommand,
  atCommand,
  files,
  setFiles,
  conversation,
  setConversation,
  isSubmitting,
  setFilesLoading,
  newConversation,
  handleStopGenerating,
  stopGenerating,
  stopsUnnamed,
  steers,
  retargets,
}: ChatFormProps) {
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const approvalTriggerRef = useRef<HTMLButtonElement>(null);
  /** The palette anchors to the whole composer, not to its own button, so it
   *  spans the composer width and sits flush above it. */
  const composerBoxRef = useRef<HTMLDivElement>(null);
  /**
   * The composer the page's route, its query, its focus requests and its one textarea id speak
   * to. A conversation beside the chat has a composer of its own, which none of those address.
   */
  const routed = index === 0;
  useFocusChatEffect(textAreaRef, routed);
  const localize = useLocalize();
  const atoms = useStore();

  const [, setIsScrollable] = useState(false);
  const [isTextAreaFocused, setIsTextAreaFocused] = useState(false);

  const chatDirection = useAtomValue(chatDirectionAtom);
  const { isTemporary, saveDrafts } = useChatSettings();

  const [showStopButton, setShowStopButton] = useAtom(showStopButtonByIndex(index));
  const plusPopoverAtom = useMemo(() => store.showPlusPopoverFamily(index), [index]);
  const mentionPopoverAtom = useMemo(() => store.showMentionPopoverFamily(index), [index]);

  const { requiresKey } = useRequiresKey();
  const target = useTargetContext();
  const methods = useChatFormContext();
  const {
    generateConversation,
    conversation: addedConvo,
    setConversation: setAddedConvo,
  } = useAddedChatContext();
  const { data: startupConfig } = useGetStartupConfig();

  const endpoint = useMemo(
    () => conversation?.endpointType ?? conversation?.endpoint,
    [conversation?.endpointType, conversation?.endpoint],
  );
  const modelSpec = useMemo(
    () => getModelSpec({ specName: conversation?.spec, startupConfig }),
    [conversation?.spec, startupConfig],
  );
  const filesLoading = useMemo(() => hasIncompleteFiles(files), [files]);
  /** Agents carry their own tool configuration, so the composer's
   *  ephemeral tool controls only apply elsewhere, and a spec can suppress them
   *  outright. Same gate the old `showEphemeralBadges` prop applied. */
  const showTools = useMemo(
    () => !!endpoint && modelSpec?.hideBadgeRow !== true && !isAgentsEndpoint(endpoint),
    [endpoint, modelSpec?.hideBadgeRow],
  );
  const conversationId = useMemo(
    () => conversation?.conversationId ?? Constants.NEW_CONVO,
    [conversation?.conversationId],
  );
  /** Set by a model spec too, whether or not it shows the tools. */
  const ephemeralAgent = useRecoilValue(ephemeralAgentByConvoId(conversationId));
  const chosenServers = isAgentsEndpoint(endpoint) ? undefined : ephemeralAgent?.mcp;
  const { conversationId: routeId } = useParams();
  const slot = useAtomValue(sessionWorkspaceSlot);
  const isNewConversation = conversationId === '' || conversationId === Constants.NEW_CONVO;
  /** A file switched off in the session rail is left out once that is saved, and a turn sent
   *  before then would still carry it, so sending waits for the save as it does for an upload. */
  const savingFileChoice = useFileExclusionPending(conversationId);
  const filesBusy = filesLoading || savingFileChoice;
  const playgroundId = useAtomValue(activePlayground);
  const playground = !!conversationId && conversationId === playgroundId;
  const disableInputs = !!requiresKey || playground;

  /** Skipped on touchscreens so a tap does not raise the keyboard. */
  const focusTextArea = useCallback(() => {
    if (window.matchMedia?.('(pointer: coarse)').matches) {
      return;
    }
    textAreaRef.current?.focus();
  }, []);

  const previousPlayground = useRef(playgroundId);
  useEffect(() => {
    if (
      previousPlayground.current &&
      previousPlayground.current === conversationId &&
      !playground &&
      document.activeElement === document.body
    ) {
      focusTextArea();
    }
    previousPlayground.current = playgroundId;
  }, [playground, playgroundId, conversationId, focusTextArea]);

  /** The welcome screen hands the composer its focus once the greeting has finished
   * landing, so the caret arrives as the screen settles rather than before it. The cue
   * is a timer, so it is honoured only while nothing else holds focus or has a popup
   * open (`canClaimWelcomeFocus`), and never on a touchscreen, where focus would raise
   * the keyboard over the welcome screen. Only the welcome screen announces it. */
  useEffect(
    () =>
      onGreetingSettled(() => {
        if (!isTouchFirst() && canClaimWelcomeFocus()) {
          textAreaRef.current?.focus();
        }
      }),
    [],
  );

  /** Actions that consume the composer from inside a popup (the during-run
   * hovercard) sit in exempted popup content, so they restore focus themselves. */
  const consumeComposer = useCallback(() => {
    methods.reset();
    focusTextArea();
  }, [methods, focusTextArea]);

  const handleTextareaFocus = useCallback(() => {
    setIsTextAreaFocused(true);
  }, []);

  const handleTextareaBlur = useCallback(() => {
    setIsTextAreaFocused(false);
  }, []);

  const answerMode = useAskAnswerMode(conversationId);
  const answerPlaceholder = answerMode.batchMode
    ? localize('com_ui_answer_questions_above')
    : (answerMode.otherLabel ?? localize('com_ui_something_else'));
  /** The composer is not a plain chat composer: it either IS this pause's
   *  answer box, or is locked behind the batch card that owns the answer. A
   *  collapsed batch is neither, it hands the composer back to the thread. */
  const composerReserved = answerMode.composerAnswers || answerMode.composerLocked;

  const { consumeDraft, preserveText, settleText, isStored } = useAutoSave({
    index,
    files,
    setFiles,
    textAreaRef,
    conversationId,
    isSubmitting,
    // While a question pause is live the composer is the answer box: drafts
    // swap to the answer's own key, and the conversation draft is restored
    // when the question resolves.
    draftId: answerMode.draftId,
    hasField: !!endpoint,
  });
  useKeptPauseText(conversationId, textAreaRef, index);

  const codeWorkspace = useCodeWorkspace(conversation, addedConvo);
  /** A first turn waits until it is known which workspace it runs in. */
  const awaitingWorkspace = codeWorkspace.state === 'loading' && !codeWorkspace.canSubmit;
  const {
    isPreparing: isPreparingFromUrl,
    settingsError: urlSettingsError,
    clearSettingsError,
  } = useQueryParams({
    routed,
    textAreaRef,
    routePending,
    targetReady: target.ready && !awaitingWorkspace,
    onBeforePrompt: preserveText,
    onPromptSettled: settleText,
  });

  /**
   * Files staged for this conversation beside the chat arrive here when it becomes the main
   * chat: put with whatever this composer holds, once, by the composer the route addresses.
   */
  const [handedFiles, setHandedFiles] = useAtom(handedComposerFilesFamily(conversationId));
  useEffect(() => {
    if (!routed || handedFiles == null) {
      return;
    }
    setHandedFiles(null);
    setFiles((current) => new Map([...current, ...handedFiles]));
  }, [handedFiles, routed, setFiles, setHandedFiles]);

  const discardFiles = useDiscardPastedFiles(index, conversationId);
  const pastedTextEdit = usePastedTextEdit({ index, files, setFiles, textAreaRef });

  /** Provenance, not the filename, decides which chips are pastes: a user can deliberately
   * upload a `pasted-text.txt`. Restored provenance comes from the files draft; marks made
   * this session are read live from the registry, so new pastes need no recompute. */
  const pastedTextFileIds = useMemo(() => {
    const draftId = getComposerDraftId(index, conversationId, isSubmitting);
    const draftIds = getFilesDraftCached(draftId).pastedTextIds ?? [];
    return new Set<string>(draftIds);
  }, [index, conversationId, isSubmitting]);
  const isPastedTextFile = useCallback(
    (file: ExtendedFile) =>
      pastedTextFileIds.has(file.file_id) ||
      (file.temp_file_id != null && pastedTextFileIds.has(file.temp_file_id)) ||
      isPastedTextFileMarked(file.file_id) ||
      isPastedTextFileMarked(file.temp_file_id),
    [pastedTextFileIds],
  );
  /** The chip's actions hide while a replacement upload or inline move is in flight, so the
   * same original cannot be acted on twice. */
  const isPasteActionPending = pastedTextEdit.isActionPending;

  const { submitMessage, submitPrompt } = useSubmitMessage();
  const projectNotice = useProjectNotice(conversation, addedConvo);
  const workspaceInSession =
    routed &&
    !isNewConversation &&
    (conversationId === routeId ||
      ((routeId == null || routeId === Constants.NEW_CONVO) && conversationId === slot?.id)) &&
    startupConfig?.interface?.sessionRail !== false;
  const { element, offline, blocked, unsent } = useWorkspacePlace(
    conversationId,
    codeWorkspace,
    workspaceInSession,
  );
  const header = routed && !isNewConversation ? element : null;
  const composerWorkspace = codeWorkspace.visible && !header && !workspaceInSession;
  /** Sending waits on this check, so its Retry shows here even where the rail has the menu. */
  const showsRecovery = codeWorkspace.visible && codeWorkspace.recovery != null && !header;
  useWorkWriter(
    routed &&
      routeId === conversationId &&
      !isNewConversation &&
      !isSubmitting &&
      !disableInputs &&
      target.ready &&
      !routePending &&
      !answerMode.composerAnswers
      ? conversationId
      : null,
    methods.setValue,
  );
  const missingFolders =
    codeWorkspace.undecided && codeWorkspace.mode === 'without_attached'
      ? codeWorkspace.environments.filter((e) => e.state === 'choose')
      : [];
  const owners = missingFolders
    .flatMap((e) => e.requiredBy?.map((agent) => agent.name || agent.id) ?? [])
    .join(', ');
  const needsFolder =
    !codeWorkspace.canSubmit && ['choose', 'missing', 'relocatable'].includes(codeWorkspace.state);
  const workspaceHint = missingFolders.length > 0 || needsFolder;
  const WorkspaceLayer = slot?.sheet ? DialogLayer : Fragment;

  /** Queued/steered sends carry their FULL submission context: explicit
   *  (possibly empty) overrides stop `ask` from vacuuming quotes or skill
   *  picks the user has staged in the composer for their NEXT message. */
  const sendNow = useCallback(
    (text: string, overrideFiles?: TMessage['files'], context?: QueuedMessageContext) =>
      submitMessage({
        text,
        overrideFiles,
        overrideQuotes: context?.quotes ?? [],
        overrideManualSkills: context?.manualSkills ?? [],
        overrideReasoning: context?.reasoningOverride ?? null,
        overrideClientRequestId: context?.clientRequestId,
        overrideRecoverySteerId: context?.recoverySteerId,
        overrideExpectedPredecessorCreatedAt: context?.expectedPredecessorCreatedAt,
        overrideQueuedMessageOrigin: context?.queuedMessageOrigin,
        sendUnchecked: context?.sendUnchecked,
      }),
    [submitMessage],
  );
  const navigate = useNavigate();
  /** Keep the user's explicit send decision in navigation state, away from URL inputs. */
  const startQueuedInNewChat = useCallback(
    (text: string) => {
      const params = new URLSearchParams({ prompt: text, submit: 'true' });
      navigate(`/c/new?${params}`, {
        state: { queuedPromptId: registerQueuedPrompt(params.get('prompt') ?? '') },
      });
    },
    [navigate],
  );
  const { editToComposer, restoreReclaimedSteer, canRestoreToComposer } = useComposerRestore({
    index,
    conversationId,
    methods,
    files,
    setFiles,
    textAreaRef,
    answerModeActive: composerReserved,
    settleText,
    persistRestoredContext: saveDrafts && !(index === 0 && isTemporary),
  });
  useReturnedDraft({
    index,
    methods,
    textAreaRef,
    isSubmitting,
    conversationId,
    editToComposer,
    canRestoreToComposer,
    answerModeActive: composerReserved,
    conversationTemporary: isTemporaryConversation(conversation),
    settleText,
  });
  /* Surfaces outside the composer (a steer cancelled from the thread) re-home
     their words through the same guarded restore the queue rail gets as a
     prop. Published while this composer is mounted; a recovery that resolves
     after it has gone finds nothing and falls back to the queue. */
  const {
    publish: publishComposerRestore,
    publishRewake,
    publishSubmit,
  } = useComposerRestoreHost();
  useEffect(() => {
    publishComposerRestore(restoreReclaimedSteer);
    return () => publishComposerRestore(null);
  }, [publishComposerRestore, restoreReclaimedSteer]);
  const steering = useSteering({
    discardFiles,
    consumeDraft,
    addedConversation: addedConvo,
    index,
    duringRun: routed || steers,
    conversationId,
    conversation,
    codeEnvironmentMode: codeWorkspace.mode,
    isSubmitting,
    answerModeActive: composerReserved,
    composerDisabled: isPreparingFromUrl,
    files,
    setFiles,
    filesLoading: filesBusy,
    sendNow,
    stopGenerating,
  });
  /* A steer retried from the thread can land in the queue after the run it
     belonged to has ended and spent its one-shot drain signal; the thread
     reaches the drain through the same host as the restore above. */
  const { rewakeDrain: steeringRewakeDrain } = steering;
  useEffect(() => {
    publishRewake(steeringRewakeDrain);
    return () => publishRewake(null);
  }, [publishRewake, steeringRewakeDrain]);

  /** Ctrl/Cmd+Enter selects the alternate; both interrupt chords use the same mode. */
  const handleDuringRunModifier = useCallback(
    (kind: 'other' | 'interrupt' | 'preempt') => {
      const text = methods.getValues('text');
      let consumed = false;
      if (kind === 'interrupt' || kind === 'preempt') {
        consumed = steering.interruptSteer(text);
      } else if (steering.effectiveAction !== 'queue') {
        consumed = steering.queueFromComposer(text);
      } else {
        consumed = steering.steerFromComposer(text);
      }
      if (consumed) {
        methods.reset();
      }
    },
    [methods, steering],
  );

  const handleKeyUp = useHandleKeyUp({
    index,
    textAreaRef,
  });
  const {
    isNotAppendable,
    handlePaste,
    handleKeyDown,
    handleCompositionStart,
    handleCompositionEnd,
  } = useTextarea({
    textAreaRef,
    submitButtonRef,
    setIsScrollable,
    /* Only picks the missing-key placeholder; preparation and answer holds live on the textarea. */
    disabled: !!requiresKey,
    playground,
    // The composer IS the free-form answer box while a question pause is live.
    placeholder: composerReserved ? answerPlaceholder : placeholder,
    // Enter stays live during a run when it can steer/queue instead of send.
    allowSubmitWhileGenerating: steering.duringRunActive || answerMode.composerAnswers,
    onDuringRunModifier: steering.duringRunActive ? handleDuringRunModifier : undefined,
    answerModeActive: answerMode.composerAnswers,
    enterToSend,
  });

  /** Attachments stand in for text only on the normal send path. Answer mode
   *  hands the composer text straight to the paused run, which answers with
   *  values and cannot consume files, so an empty draft must stay unsubmittable
   *  there rather than enabling a button whose submit is silently dropped. */
  const submittableFileCount = composerReserved ? 0 : files.size;
  /** Replies to quoted passages are text of the message, so they can go out with nothing else. */
  const replies = useAtomValue(pendingRepliesByConvoId(conversationId));
  const hasReplies = !composerReserved && replies.length > 0;
  /** One menu for the main chat, so split-view doesn't double it, and one for the side chat. */
  const servesSelection = routed || index === SIDE_CHAT_PANE;
  const hasInlinePaste = useMemo(() => {
    if (composerReserved || filesLoading) return false;
    for (const file of files.values()) if (isInlineablePastedText(file)) return true;
    return false;
  }, [composerReserved, filesLoading, files]);

  const { ref, ...registerProps } = methods.register('text', {
    required: submittableFileCount === 0 && !hasReplies,
    onChange: useCallback(
      (e: React.ChangeEvent<HTMLTextAreaElement>) =>
        methods.setValue('text', e.target.value, { shouldValidate: true }),
      [methods],
    ),
  });

  const composerItems = useComposerItems(conversationId, true, servesSelection);
  const attachTarget = useAttachTarget(conversation, disableInputs);
  const hasPromptsAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const idleActions = useMemo(
    () => ({
      prompts: hasPromptsAccess && slashCommand,
      /* A mention picks the conversation's model: main chat's, or one that is changed in place. */
      mentions: atCommand && (routed || retargets),
      attach: attachTarget.canAttach,
    }),
    [routed, retargets, hasPromptsAccess, atCommand, slashCommand, attachTarget.canAttach],
  );
  const { submitText: submitAnswerText } = answerMode;
  const dictationAnswerModeActive = answerMode.composerAnswers;
  /** The draft cannot be edited: no key, a non-appendable conversation, a question card holding
   *  the answer, or a URL prompt still being prepared. Typing, dictation and sending all stop here;
   *  sending has further gates of its own. */
  const draftBlocked =
    disableInputs || isNotAppendable || answerMode.composerLocked || isPreparingFromUrl;
  const speechDisabled = !speechSettingsInitialized || draftBlocked;
  /** The same gate `onSubmit` applies: while a question pause is live the
   * composer IS the answer box, so a dictated turn has to answer it rather
   * than start a turn the paused run would drop. */
  const dictationAsk = useCallback<TAskFunction>(
    (props) => {
      if (playground) return;
      if (dictationAnswerModeActive && submitAnswerText(props.text)) {
        return;
      }
      return submitMessage({ text: props.text });
    },
    [dictationAnswerModeActive, submitAnswerText, submitMessage, playground],
  );
  /** Main chat's replies are the only ones read aloud, so only its composer has one to wait for. */
  const converses = handsFree && routed;
  const dictation = useDictation({
    ask: dictationAsk,
    duringRunSubmit: steering.duringRunActive ? steering.submitDuringRun : undefined,
    methods,
    /* Answer mode leaves the run submitting while handing the composer over,
       which is exactly when speech must still reach it: the send button is
       enabled on the same terms. */
    isSubmitting: (isSubmitting && !dictationAnswerModeActive) || answerMode.composerLocked,
    filesLoading: filesBusy,
    /* A dictated question answer is cleared by answer mode only after the
       resume succeeds. A transient failure must leave the transcript intact. */
    deferComposerReset: dictationAnswerModeActive,
    answerDraftId: answerMode.draftId,
    disabled: speechDisabled,
    autoSendText,
    handsFree: converses,
    speechToText,
    index,
  });
  const conversing = useHandsFree({
    index,
    enabled: converses,
    dictation,
    conversationId,
    answering: dictationAnswerModeActive,
    /** A reply being written, or waiting to be sent, is a draft too. */
    getDraft: () =>
      atoms.get(replyTargetByConvoId(conversationId))?.quote ??
      replies[0]?.quote ??
      methods.getValues('text') ??
      '',
  });
  const uploadingCount = useMemo(() => {
    let count = 0;
    for (const file of files.values()) {
      if (file.progress < 1 && !isInlineablePastedText(file)) {
        count++;
      }
    }
    return count;
  }, [files]);

  /* The abort is generation-scoped and inert until the start POST installs the
     epoch. */
  const canStop = stopsUnnamed || steering.canControlGeneration;

  /* Memoized for `memo(Bar)`: an inline element is a new identity every render,
     and this component re-renders on every keystroke. `Actions` reads the draft
     itself, so nothing here changes with it. */
  const actionSlot = useMemo(
    () => (
      <Actions
        submitButtonRef={submitButtonRef}
        isSubmitting={isSubmitting}
        answersAsk={answerMode.composerAnswers}
        hasEndpoint={!!endpoint}
        steering={steering}
        isNewConversation={isNewConversation}
        getText={() => methods.getValues('text')}
        onConsumed={consumeComposer}
        enterToSend={enterToSend}
        fileCount={submittableFileCount}
        hasInlinePaste={hasInlinePaste}
        hasReplies={hasReplies}
        sendDisabled={
          draftBlocked ||
          filesBusy ||
          !target.ready ||
          routePending ||
          (!codeWorkspace.canSubmit && !offline)
        }
        duringRunDisabled={filesBusy || isPreparingFromUrl}
        showStopButton={showStopButton}
        setShowStopButton={setShowStopButton}
        stop={handleStopGenerating}
        canStop={canStop}
        isPreparingFromUrl={isPreparingFromUrl}
      />
    ),
    [
      isSubmitting,
      answerMode.composerAnswers,
      endpoint,
      steering,
      isNewConversation,
      methods,
      consumeComposer,
      enterToSend,
      submittableFileCount,
      hasInlinePaste,
      hasReplies,
      filesBusy,
      isPreparingFromUrl,
      draftBlocked,
      target.ready,
      routePending,
      codeWorkspace.canSubmit,
      offline,
      showStopButton,
      setShowStopButton,
      handleStopGenerating,
      canStop,
    ],
  );

  const approvalSlot = useMemo(
    () => (
      <div
        className={cn(
          'flex items-center gap-1.5 empty:hidden',
          composerWorkspace && 'max-sm:max-w-44 max-sm:flex-wrap max-sm:justify-end',
        )}
      >
        <Suspense fallback={null}>
          <CodeApprovalMenu
            conversation={conversation}
            index={index}
            addedConversation={addedConvo}
            codeEnvironmentMode={codeWorkspace.mode}
            setConversation={setConversation}
            disabled={disableInputs}
          />
        </Suspense>
        {index === 0 && conversationId != null && (
          <PendingToolApprovalButton
            conversationId={conversationId}
            triggerRef={approvalTriggerRef}
          />
        )}
      </div>
    ),
    [
      composerWorkspace,
      conversation,
      addedConvo,
      codeWorkspace.mode,
      setConversation,
      disableInputs,
      index,
      conversationId,
    ],
  );

  const bottomClearance = composerClearance({
    isLandingPage,
    footerBelow,
    floating: centerFormOnLanding && !isSubmitting,
  });

  /** Answer mode, then during-run steering or queueing (a run in flight, or a
   *  queued follow-up about to start), then an ordinary send: the same route
   *  for typed, dictated, and shortcut-bound submissions. */
  const submitComposerText = useCallback(
    (data: { text: string }, options?: Parameters<SubmitComposer>[0]): false | void =>
      playground ||
      !target.ready ||
      routePending ||
      (!isSubmitting && !answerMode.composerAnswers && blocked())
        ? false
        : submitFromComposer(
            {
              answerMode,
              steering,
              submitMessage: (message) => {
                const result = submitMessage({ ...message, ...options });
                if (result !== false) {
                  clearAllDrafts(getPendingDraftId(index));
                }
                return result;
              },
              reset: () => methods.reset(),
            },
            data,
          ),
    [
      answerMode,
      steering,
      submitMessage,
      methods,
      index,
      target.ready,
      routePending,
      playground,
      isSubmitting,
      blocked,
    ],
  );
  /** The card of a message a plugin could not check sends what the box holds now. */
  useEffect(() => {
    publishSubmit((options) => {
      const text = methods.getValues('text') ?? '';
      if (options?.withoutFiles && text.trim() === '') {
        return false;
      }
      const sent = !isPreparingFromUrl && submitComposerText({ text }, options) !== false;
      if (sent && options?.withoutFiles) {
        setFiles(new Map());
        clearAllDrafts(getComposerDraftId(index, conversationId, false));
      }
      focusTextArea();
      return sent;
    });
    return () => publishSubmit(null);
  }, [
    publishSubmit,
    methods,
    isPreparingFromUrl,
    submitComposerText,
    focusTextArea,
    setFiles,
    index,
    conversationId,
  ]);

  return (
    <ComposerFrame
      onSubmit={methods.handleSubmit((data) => {
        if (!isPreparingFromUrl && submitComposerText(data) !== false) {
          clearSettingsError();
        }
      })}
      direction={chatDirection}
      maximizeChatSpace={maximizeChatSpace}
      clearanceClassName={bottomClearance}
      focused={isTextAreaFocused}
      isTemporary={isTemporary}
      surfaceRef={composerBoxRef}
      onFocusDraft={focusTextArea}
      quote={
        servesSelection && (
          <Selection
            index={index}
            conversationId={conversationId}
            canSpeak={speechToText && !speechDisabled}
            canDictate={!dictation.active && !dictation.startDisabled}
            canAskBeside={
              routed &&
              !isNewConversation &&
              !isRetiredEndpoint(conversation?.endpoint) &&
              !isRetiredEndpoint(conversation?.endpointType)
            }
            isSubmitting={isSubmitting}
            onFocusComposer={focusTextArea}
          />
        )
      }
      queue={
        <>
          <Queue
            steering={steering}
            conversationId={conversationId}
            isSubmitting={isSubmitting}
            onRestoreToComposer={restoreReclaimedSteer}
            canRestoreToComposer={canRestoreToComposer}
            onStartNewChat={startQueuedInNewChat}
          />
          <SignIn
            index={index}
            conversation={conversation}
            chosen={chosenServers}
            showTools={showTools}
            onDone={focusTextArea}
          />
        </>
      }
      contextRail={
        project || projectNotice.length > 0 || showsRecovery ? (
          <>
            {showsRecovery && (
              <Suspense fallback={null}>
                <CodeWorkspaceMenu
                  setConversation={setConversation}
                  workspace={codeWorkspace}
                  disabled={disableInputs || isSubmitting}
                />
              </Suspense>
            )}
            {project ? <ProjectLandingChip project={project} /> : null}
            {projectNotice.map((line) => (
              <p key={line} role="status" className="text-text-secondary min-w-0 px-2.5 text-xs">
                {line}
              </p>
            ))}
          </>
        ) : undefined
      }
      popovers={
        <>
          <UpdateComposer
            conversationId={conversationId}
            /** The page's address leads back to main chat; a temporary side chat is in no list. */
            reachable={routed || !isTemporaryConversation(conversation)}
            files={files}
            isStored={isStored}
          />
          {header &&
            createPortal(
              <Suspense fallback={null}>
                <CodeWorkspaceMenu
                  header
                  setConversation={setConversation}
                  workspace={codeWorkspace}
                  disabled={disableInputs || isSubmitting}
                  inspectOnly={isSubmitting && !disableInputs && codeWorkspace.locked}
                />
              </Suspense>,
              header,
            )}
          {workspaceInSession &&
            !codeWorkspace.recovery &&
            slot?.id === conversationId &&
            (codeWorkspace.visible || !!conversation?.codeWorkspaces?.length) &&
            createPortal(
              <WorkspaceLayer>
                <Suspense fallback={null}>
                  <CodeWorkspaceMenu
                    setConversation={setConversation}
                    workspace={codeWorkspace}
                    disabled={disableInputs || isSubmitting}
                    inspectOnly={isSubmitting && !disableInputs && codeWorkspace.locked}
                    factsOnly={!!header}
                    session={conversation?.codeWorkspaces ?? []}
                  />
                </Suspense>
              </WorkspaceLayer>,
              slot.element,
            )}
          {routed && (
            <Suspense fallback={null}>
              <Mention
                index={index}
                popoverAtom={plusPopoverAtom}
                newConversation={generateConversation}
                textAreaRef={textAreaRef}
                commandChar="+"
                placeholder="com_ui_add_model_preset"
              />
            </Suspense>
          )}
          {(routed || retargets) && (
            <Suspense fallback={null}>
              <Mention
                index={index}
                popoverAtom={mentionPopoverAtom}
                newConversation={newConversation}
                textAreaRef={textAreaRef}
                inPlace={!routed}
              />
            </Suspense>
          )}
          <Suspense fallback={null}>
            <PromptsCommand index={index} textAreaRef={textAreaRef} submitPrompt={submitPrompt} />
          </Suspense>
          {index === 0 && (
            <Suspense fallback={null}>
              <AskUserQuestionPopover conversationId={conversationId} textAreaRef={textAreaRef} />
            </Suspense>
          )}
          {index === 0 && conversationId != null && (
            <PendingToolApprovalPanel
              conversationId={conversationId}
              triggerRef={approvalTriggerRef}
            />
          )}
          <Suspense fallback={null}>
            <SkillsCommand
              index={index}
              textAreaRef={textAreaRef}
              conversationId={conversationId}
              agentId={conversation?.agent_id}
            />
          </Suspense>
        </>
      }
      hints={
        <DraftHints
          control={methods.control}
          hasReplies={hasReplies}
          index={index}
          enterToSend={enterToSend}
          isSubmitting={isSubmitting}
          duringRunActive={steering.duringRunActive}
          canControlGeneration={steering.canControlGeneration}
          duringRunAction={steering.effectiveAction}
          /* A staged reasoning choice forces the message to queue, and the
           send-now chord then queues too; do not advertise it. */
          canSteer={steering.canSteer && steering.pendingReasoningOverride == null}
          answerModeActive={answerMode.active}
          uploadingCount={uploadingCount}
          awaitingWorkspace={awaitingWorkspace}
          idleActions={idleActions}
        />
      }
    >
      <TextareaHeader addedConvo={addedConvo} setAddedConvo={setAddedConvo}>
        {playground && <PlaygroundChip conversationId={conversationId} />}
      </TextareaHeader>
      <Tray
        items={composerItems}
        focusComposer={focusTextArea}
        conversation={conversation}
        files={files}
        setFiles={setFiles}
        setFilesLoading={setFilesLoading}
        index={index}
        isPastedTextFile={isPastedTextFile}
        isPasteActionPending={isPasteActionPending}
        onEditPastedText={pastedTextEdit.openEditor}
        onMovePastedTextInline={pastedTextEdit.moveInline}
      />
      <PastedTextDialog
        edit={pastedTextEdit.editing}
        onClose={pastedTextEdit.closeEditor}
        onSave={pastedTextEdit.saveEdit}
      />
      {endpoint ? (
        <DraftField
          control={methods.control}
          chatDirection={chatDirection}
          textAreaRef={textAreaRef as React.MutableRefObject<HTMLTextAreaElement | null>}
          inputRef={ref}
          dictationActive={dictation.active}
          locked={answerMode.composerLocked}
          ariaLabel={localize('com_ui_message_input')}
          textareaProps={{
            ...registerProps,
            disabled: draftBlocked,
            onPaste: handlePaste,
            onKeyDown: (e) => {
              // Answer mode consumes option-navigation keys from the
              // empty composer; everything else follows the normal path.
              if (answerMode.handleComposerKeyDown(e)) {
                return;
              }
              handleKeyDown(e);
            },
            onInput: conversing.end,
            onKeyUp: handleKeyUp,
            onCompositionStart: handleCompositionStart,
            onCompositionEnd: handleCompositionEnd,
            id: composerTextareaId(index),
            tabIndex: 0,
            'data-testid': 'text-input',
            onFocus: handleTextareaFocus,
            onBlur: handleTextareaBlur,
            'aria-describedby': cn(
              composerHintId(index),
              workspaceHint && `code-workspace-hint-${index}`,
            ),
          }}
        />
      ) : (
        <ComposerFieldPlaceholder />
      )}
      {(target.failed || target.failure != null) &&
        (() => {
          let fallbackError: unknown = null;
          if (target.denied) {
            fallbackError = { status: 403 };
          } else if (target.missing) {
            fallbackError = { status: 404 };
          }
          return (
            <div className="px-5 pb-2">
              <ErrorCard
                inline
                message={localize(targetFailureKey(target))}
                manualRetryFailed={target.failure?.manualRetryFailed}
                action={retryAction(
                  target.failure ?? {
                    error: fallbackError,
                    isRetrying: false,
                    retry: target.retry,
                  },
                  localize('com_ui_retry'),
                )}
              />
            </div>
          );
        })()}
      {/* Mounted for the composer's lifetime: a live region that appears with its text already
          in it is often not announced. */}
      <div role="status" className="text-text-secondary text-sm">
        {(isPreparingFromUrl || urlSettingsError) && (
          <p className="px-5 pb-2">
            {localize(urlSettingsError ? 'com_ui_url_settings_failed' : 'com_ui_sending')}
          </p>
        )}
        {unsent && <WorkspaceNotice machine={unsent} />}
        {workspaceHint && (
          <p id={`code-workspace-hint-${index}`} className="px-5 pb-2">
            {needsFolder && localize('com_ui_code_choose_first')}
            {!needsFolder &&
              (owners && codeWorkspace.environments.length > 1
                ? localize('com_ui_code_without_folder_for', { 0: owners })
                : localize('com_ui_code_without_folder'))}
          </p>
        )}
      </div>
      {/* The composer is what keeps MCP connection and authorization state
          current wherever its ephemeral tools apply; the Agent Builder's
          tool library reads the same cache, so without this a server it
          lists reads as unknown and offers to connect instead of toggling. */}
      <BadgeRowProvider
        conversationId={conversationId}
        specName={conversation?.spec}
        isSubmitting={isSubmitting}
        observeToolAuthorization={showTools}
      >
        <Bar
          index={index}
          disabled={disableInputs}
          agentId={conversation?.agent_id}
          /* The RAW endpoint, not the effective type above: the attach
             destinations resolve the provider from its name, so a
             custom endpoint reduced to `custom` loses the uploads its
             provider actually takes (OpenRouter's video and audio).
             `endpointType` beside it carries the resolved type. */
          endpoint={conversation?.endpoint}
          endpointType={attachTarget.endpointType}
          endpointFileConfig={attachTarget.endpointFileConfig}
          useResponsesApi={attachTarget.useResponsesApi}
          conversationId={conversationId}
          conversation={conversation}
          files={files}
          setFiles={setFiles}
          setFilesLoading={setFilesLoading}
          canAttach={attachTarget.canAttach}
          anchorRef={composerBoxRef}
          showTools={showTools}
          isSubmitting={isSubmitting}
          showSpeech={speechToText}
          speechDisabled={speechDisabled}
          dictation={dictation}
          approvalSlot={
            composerWorkspace && !codeWorkspace.recovery ? (
              <div className="flex min-w-0 items-center gap-1.5">
                <Suspense fallback={null}>
                  <CodeWorkspaceMenu
                    setConversation={setConversation}
                    workspace={codeWorkspace}
                    disabled={disableInputs || isSubmitting}
                    inspectOnly={isSubmitting && !disableInputs && codeWorkspace.locked}
                  />
                </Suspense>
                {approvalSlot}
              </div>
            ) : (
              approvalSlot
            )
          }
          actionSlot={actionSlot}
          hasAddedConversation={addedConvo != null}
        />
        <Suspense fallback={null}>
          <ToolDialogs />
        </Suspense>
      </BadgeRowProvider>
      {/* Reads main chat's run and owns the page's one audio element. */}
      {routed && textToSpeech && automaticPlayback && (
        <AutoPlayAudio index={index} onFinished={conversing.resume} />
      )}
    </ComposerFrame>
  );
});
ChatForm.displayName = 'ChatForm';

/**
 * Wrapper that subscribes to ChatContext and passes stable individual values
 * to the memo'd ChatForm. This prevents ChatForm from re-rendering on every
 * streaming chunk: it only re-renders when the specific values it uses change.
 */
function ChatFormWrapper({
  index = 0,
  placeholder,
  project,
  routePending = false,
  isLandingPage,
  /** Defaults to the atom's own default (`atomWithLocalStorage('enterToSend',
   *  true)`) so call sites that predate this prop, mainly tests, keep their
   *  prior behavior without passing it explicitly. */
  enterToSend = true,
  /** Same reason, from `atomWithLocalStorage('autoSendText', -1)`. */
  autoSendText = -1,
  /** Same reason, from the `speechSettingsInitialized` atom's `false`. */
  speechSettingsInitialized = false,
  footerBelow,
  centerFormOnLanding,
}: {
  index?: number;
  placeholder?: string;
  project?: TChatProject;
  routePending?: boolean;
  enterToSend?: boolean;
  autoSendText?: number;
  speechSettingsInitialized?: boolean;
  isLandingPage: boolean;
  footerBelow: boolean;
  centerFormOnLanding: boolean;
}) {
  /** The app's preferences, from the chat view that hosts this composer (main chat's or a side
   *  chat's), or their defaults outside one. */
  const {
    speechToText,
    textToSpeech,
    automaticPlayback,
    handsFree,
    maximizeChatSpace,
    slashCommand,
    atCommand,
  } = useComposerPreferences();
  const {
    files,
    setFiles,
    conversation,
    setConversation,
    isSubmitting,
    setFilesLoading,
    newConversation,
    handleStopGenerating,
    stopGenerating,
    stopsUnnamed = false,
    steers = false,
    retargets = false,
  } = useChatContext();

  /**
   * Stabilize conversation reference: only update when rendering-relevant fields change,
   * not on every metadata update (e.g., title generation during streaming).
   */
  const hasMessages = (conversation?.messages?.length ?? 0) > 0;
  const stableConversation = useMemo(
    () => conversation,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      conversation?.conversationId,
      conversation?.endpoint,
      conversation?.endpointType,
      conversation?.agent_id,
      conversation?.chatProjectId,
      conversation?.spec,
      conversation?.useResponsesApi,
      conversation?.model,
      conversation?.maxContextTokens,
      conversation?.codeApprovalMode,
      conversation?.codeEnvironmentMode,
      conversation?.codeWorkspaces,
      /** The composer's reasoning control reads its configured value off this
       *  object. Leaving these out held the old level on screen after a
       *  Parameters-panel edit, while the next send already used the new one. */
      conversation?.reasoning_effort,
      conversation?.effort,
      conversation?.thinkingLevel,
      conversation?.thinkingBudget,
      /** The attach picker resolves the upload route from it, and a Responses
       *  routing policy can send web-search turns to a different route. */
      conversation?.web_search,
      hasMessages,
    ],
  );

  /** Stabilize function refs so they never trigger ChatForm re-renders */
  const handleStopRef = useRef(handleStopGenerating);
  handleStopRef.current = handleStopGenerating;
  const stableHandleStop = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => handleStopRef.current(e),
    [],
  );

  const newConvoRef = useRef(newConversation);
  newConvoRef.current = newConversation;
  const stableNewConversation: ConvoGenerator = useCallback(
    (...args: Parameters<ConvoGenerator>): ReturnType<ConvoGenerator> =>
      newConvoRef.current(...args),
    [],
  );

  const stopRef = useRef(stopGenerating);
  stopRef.current = stopGenerating;
  const stableStop = useCallback(() => {
    void stopRef.current();
  }, []);

  return (
    <ChatForm
      index={index}
      enterToSend={enterToSend}
      autoSendText={autoSendText}
      speechSettingsInitialized={speechSettingsInitialized}
      placeholder={placeholder}
      project={project}
      routePending={routePending}
      isLandingPage={isLandingPage}
      footerBelow={footerBelow}
      centerFormOnLanding={centerFormOnLanding}
      speechToText={speechToText}
      textToSpeech={textToSpeech}
      automaticPlayback={automaticPlayback}
      handsFree={handsFree}
      maximizeChatSpace={maximizeChatSpace}
      slashCommand={slashCommand}
      atCommand={atCommand}
      files={files}
      setFiles={setFiles}
      conversation={stableConversation}
      setConversation={setConversation}
      isSubmitting={isSubmitting}
      setFilesLoading={setFilesLoading}
      newConversation={stableNewConversation}
      handleStopGenerating={stableHandleStop}
      stopGenerating={stableStop}
      stopsUnnamed={stopsUnnamed}
      steers={steers}
      retargets={retargets}
    />
  );
}

ChatFormWrapper.displayName = 'ChatFormWrapper';

export default ChatFormWrapper;
