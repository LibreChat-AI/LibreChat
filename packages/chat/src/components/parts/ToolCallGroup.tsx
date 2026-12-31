import { useState, useRef, useMemo, useEffect, useContext, useCallback } from 'react';
import { cn, useLocalize } from '@librechat/client';
import { Tools, Constants, ContentTypes } from 'librechat-data-provider';
import { ListChecks, MessageCircleQuestion, TriangleAlert, Users } from 'lucide-react';
import type { TAttachment, StoredContentPart } from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import type { ToolMeta } from '../../core/parts/outcome';
import type { PartWithIndex } from '../../core/content';
import {
  LoneGroupContext,
  SoleToolContext,
  DisclosureReportContext,
  RecoveredContext,
  GeneratedToolLabelContext,
} from '../../react/parts/disclosure';
import { useFoldPath, FoldRail, useRailHover, revealFoldHeader, FoldHeaderContext } from './rail';
import { getBatchActivityLabelPart, getActivityLabelText } from '../../core/parts/activityLabels';
import { scheduleMessageContentLayoutReconcile } from '../../react/messages/messageLayout';
import { FailedRevealContext, useFailedReveal, useFailedRevealTrigger } from './reveal';
import { hasPendingApprovalInPart, hasPendingAuthInPart } from '../../core/pending';
import { memberKeys, ReplyContext, useKeptFocus } from '../../react/parts/memory';
import { getToolDisplayLabel, parseToolName } from '../../core/parts/toolLabels';
import { getOutcomeStatus, summarizeSpan } from '../../core/parts/outcome';
import { isToolCompleted, isLivePausedAsk } from './group/paused';
import { ToolAuthWarning, ToolAuthWarningContext } from './auth';
import { FOLD_RAIL_CLASSES, ROW_GLYPH_SLOT } from './rows';
import { awaitingRefusal } from '../../react/parts/pause';
import { useLiveAskPauses } from '../../react/parts/ask';
import { useIsAnswered } from '../../react/parts/inputs';
import { mapAttachments } from '../../core/attachments';
import { getStandardToolCall } from './phase/activity';
import { useMessagePartsHost } from '../../react/host';
import useServerIcons from '../../react/parts/icons';
import useToolLabels from '../../react/parts/labels';
import useExpandCollapse from './useExpandCollapse';
import { ASK_USER_QUESTION } from '../../core/ask';
import StackedToolIcons from './StackedToolIcons';
import { HeaderActionSlotContext } from './slot';
import { AttachmentGroup } from './Attachment';
import { getSourceDomains } from './sources';
import ToolGroupHeader from './group/Header';
import SearchVerticals from './verticals';
import ToolGroupBody from './group/Body';
import { DoubtCount } from './rating';
import { useFoldParts } from './fold';
import { Fix } from './Fix';

export interface ToolCallGroupProps {
  parts: PartWithIndex[];
  isSubmitting: boolean;
  isLast: boolean;
  showThinking: boolean;
  /** Prose after this batch ends its streaming expansion window. */
  followedByAnswer?: boolean;
  renderPart: (
    part: StoredContentPart,
    idx: number,
    isLastPart: boolean,
    onToolExpand?: () => void,
  ) => React.ReactNode;
  lastContentIdx: number;
  groupAttachments?: TAttachment[];
  /** The group's owned attachments for header glyphs AND outcomes, even when
   *  a parent phase hoists the files and `groupAttachments` is withheld. */
  sourceAttachments?: TAttachment[];
  initialExpansionState?: ToolCallGroupExpansionState;
  onExpansionChange?: (state: ToolCallGroupExpansionState) => void;
  /** Activity-label part terminating this block; when it carries generated
   *  text the header shows that text instead of the default tool summary. */
  labelPart?: PartWithIndex;
  /** True inside a completed phase card. The phase summary already speaks for
   *  this activity, so the group defaults collapsed and never auto-expands —
   *  a remount into the folding card must not toggle open and shut again
   *  while the parent entrance is playing. A pending approval overrides the
   *  suppression: a phase can resolve while an approval inside it still
   *  blocks the run, and hiding that card behind a second collapsed
   *  disclosure would bury the action the run is waiting on. */
  withinActivityPhase?: boolean;
  /** The phase header owns the failure pill even while its live groups stay expandable. */
  parentPhaseOwnsFailurePill?: boolean;
  /** The app's embedded views for the group's attachments, drawn under its files. */
  renderAppViews?: (attachments: TAttachment[]) => React.ReactNode;
}

export type ToolCallGroupExpansionState = {
  isExpanded: boolean;
  userOverride: boolean;
};

function waitingLabel(
  localize: ReturnType<typeof useLocalize>,
  ran: number,
  waiting: number,
): string {
  if (!ran) {
    return localize(waiting === 1 ? 'com_ui_action_waiting' : 'com_ui_pending_actions', {
      0: String(waiting),
    });
  }
  return localize(ran === 1 ? 'com_ui_one_action_waiting' : 'com_ui_actions_waiting', {
    0: String(ran),
    1: String(waiting),
  });
}

export default function ToolCallGroup({
  parts,
  isSubmitting,
  isLast,
  showThinking,
  followedByAnswer = false,
  renderPart,
  lastContentIdx,
  groupAttachments,
  sourceAttachments,
  initialExpansionState,
  onExpansionChange,
  labelPart,
  withinActivityPhase = false,
  parentPhaseOwnsFailurePill = false,
  renderAppViews,
}: ToolCallGroupProps): React.JSX.Element {
  const localize = useLocalize();
  const host = useMessagePartsHost();
  const liveAskPauses = useLiveAskPauses();
  /** The host's preference, so an embedding host that turns smoothing off is honored. */
  const smoothStreaming = host.useSmoothStreaming();
  const { names: mcpServerNames, icons: mcpIconMap } = useServerIcons();
  const findLabel = useToolLabels();
  const rootRef = useRef<HTMLDivElement | null>(null);
  useFoldParts(rootRef, parts);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const railHover = useRailHover();
  const phaseHeader = useContext(FoldHeaderContext);
  const cancelLayoutReconcileRef = useRef<(() => void) | null>(null);
  const retainedForPendingApprovalRef = useRef(false);

  /** Re-keyed by tool-call id so each part's metadata sees only its own
   *  attachments: `groupAttachments` arrives flattened across the group. */
  const attachmentsByToolCallId = useMemo(
    () => mapAttachments(sourceAttachments ?? groupAttachments ?? []),
    [sourceAttachments, groupAttachments],
  );
  /** `parts` may include interleaved reasoning ("Thoughts") parts that render
   *  inside the body but are not actions. Count and summarize only the real
   *  tool calls so the header and stacked icons stay accurate. */
  const recovered = useContext(RecoveredContext);
  const toolEntries = useMemo(() => {
    const summary = summarizeSpan(
      parts.map(({ part }) => part),
      attachmentsByToolCallId,
      recovered,
    );
    const entries: Array<{ meta: ToolMeta; part: StoredContentPart }> = [];
    for (const { part } of parts) {
      const meta = summary.metaOf(part);
      if (meta == null) {
        continue;
      }
      const refused = isSubmitting && !meta.hasOutput && awaitingRefusal(getStandardToolCall(part));
      entries.push({ meta: refused ? { ...meta, notRun: true } : meta, part });
    }
    return entries;
  }, [parts, attachmentsByToolCallId, recovered, isSubmitting]);
  const count = toolEntries.length;
  const generatedPhaseLabel = useContext(GeneratedToolLabelContext);
  const phaseSole = useContext(SoleToolContext);
  const parentActionSlot = useContext(HeaderActionSlotContext);
  const [actionSlot, setActionSlot] = useState<HTMLSpanElement | null>(null);
  /** Approval state is read from the RAW parts, not `toolEntries`: a pending
   *  call can be nested inside a subagent's content, which never surfaces as
   *  a tool entry here. */
  const isAnswered = useIsAnswered();
  const pendingCount = useMemo(
    () => parts.reduce((n, { part }) => n + Number(hasPendingApprovalInPart(part, isAnswered)), 0),
    [parts, isAnswered],
  );
  const hasPendingApproval = pendingCount > 0;
  const activityLabel = getBatchActivityLabelPart(labelPart?.part);
  const activityLabelText = getActivityLabelText(activityLabel);
  /** The label's verdict outranks the calls' only when the whole batch failed;
   *  a partial batch has mixed outcomes, and its failed rows say what went wrong. */
  const activityFailed =
    activityLabel?.status === 'failed' &&
    (count === 0 || toolEntries.every(({ meta }) => meta.failed));
  /** A settled, filled label is itself a completion proof: the PostToolBatch
   *  claim only happens after every output in the batch returned. Without
   *  it, a tool that legitimately returns an empty string reads as
   *  `hasOutput: false` forever and its labeled group never auto-collapses. */
  const labelSettled =
    activityLabelText.length > 0 &&
    (labelPart?.part as { pending?: boolean } | undefined)?.pending !== true;
  /** A detached task's dispatch step closes with a handle as its output, so
   *  the call reads as done while the work is still going. Only the code
   *  cards interpret that handle and say "Running in background"; a generic
   *  MCP or action row reports the closed step as ran, and the header must
   *  not contradict the row it sits above. */
  const detachedRunning = useMemo(
    () =>
      toolEntries.some(
        ({ meta }) =>
          meta.background === 'running' &&
          !meta.cancelled &&
          !meta.failed &&
          parseToolName(meta.name, mcpServerNames).friendlyKey === 'com_ui_tool_name_code',
      ),
    [toolEntries, mcpServerNames],
  );
  const {
    allCompleted,
    ran,
    pausedAskCount,
    hasLiveAskPause,
    hasRunningCall,
    hasActiveToolCall,
    preparingCount,
    executingCount,
  } = useMemo(() => {
    let ran = 0;
    let everyCompleted = true;
    let pausedAsk = 0;
    let activeNonPaused = false;
    let activeAny = false;
    let preparing = 0;
    let executing = 0;
    for (const { meta, part } of toolEntries) {
      if (meta.notRun) continue;
      const completed = isToolCompleted(meta, part);
      if (!meta.unreported && (completed || meta.failed || meta.cancelled)) ran++;
      if (completed) {
        continue;
      }
      everyCompleted = false;
      activeAny = true;
      if (hasPendingApprovalInPart(part, isAnswered)) continue;
      if (isSubmitting && isLivePausedAsk(meta, part, liveAskPauses)) {
        pausedAsk++;
        continue;
      }
      if (!meta.failed && !meta.cancelled) {
        if (meta.preparing) {
          preparing++;
        } else {
          executing++;
        }
        activeNonPaused = true;
      }
    }
    return {
      ran,
      allCompleted: !detachedRunning && pausedAsk === 0 && (labelSettled || everyCompleted),
      pausedAskCount: pausedAsk,
      hasLiveAskPause: pausedAsk > 0,
      hasRunningCall: detachedRunning || (isSubmitting && !labelSettled && activeNonPaused),
      hasActiveToolCall: isSubmitting && activeAny,
      preparingCount: preparing,
      executingCount: executing,
    };
  }, [toolEntries, isSubmitting, labelSettled, detachedRunning, liveAskPauses, isAnswered]);
  const sourceDomains = useMemo(
    () => getSourceDomains(sourceAttachments ?? groupAttachments, 3),
    [sourceAttachments, groupAttachments],
  );
  const iconToolNames = useMemo(() => toolEntries.map(({ meta }) => meta.iconName), [toolEntries]);

  /** Summarize tool families and outcomes without repeating call counts. */
  const activitySummary = useMemo(() => {
    const toolLabels = new Set<string>();
    let webSearchCount = 0;
    let fileSearchCount = 0;
    let subagentCount = 0;
    let askQuestionCount = 0;
    let taskCheckCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let unreportedCount = 0;
    let emptyCount = 0;
    let doubtfulCount = 0;
    let notRunCount = 0;

    for (const { meta: tool } of toolEntries) {
      if (tool.name === Tools.web_search) {
        webSearchCount++;
      } else if (tool.name === 'file_search' || tool.name === 'retrieval') {
        fileSearchCount++;
      } else if (tool.name === Constants.SUBAGENT) {
        subagentCount++;
      } else if (tool.name === ASK_USER_QUESTION) {
        askQuestionCount++;
      } else if (tool.name === Constants.CHECK_BACKGROUND_TASK) {
        taskCheckCount++;
      }
      if (tool.failed) {
        failedCount++;
      }
      if (tool.cancelled) {
        cancelledCount++;
      }
      if (tool.empty) {
        emptyCount++;
      }
      if (tool.doubtful) {
        doubtfulCount++;
      }
      if (tool.notRun) {
        notRunCount++;
      }
      if (tool.unreported) {
        unreportedCount++;
      }
      if (!tool.name) {
        continue;
      }
      const label =
        tool.label ??
        findLabel(tool.name)?.name ??
        getToolDisplayLabel(tool.name, localize, mcpServerNames);
      toolLabels.add(label);
    }

    const labels = Array.from(toolLabels);
    const toolNameSummary =
      labels.length <= 3
        ? labels.join(', ')
        : `${labels.slice(0, 3).join(', ')}, +${labels.length - 3}`;

    return {
      webSearchCount,
      fileSearchCount,
      subagentCount,
      askQuestionCount,
      taskCheckCount,
      failedCount,
      cancelledCount,
      unreportedCount,
      emptyCount,
      doubtfulCount,
      notRunCount,
      toolNameSummary,
    };
  }, [toolEntries, localize, mcpServerNames, findLabel]);

  /** Reasoning interleaved with the tool calls renders inside the body but is
   *  hidden while collapsed. Note it in the header's accessible label so screen
   *  readers know the group also contains thoughts. */
  const hasReasoning = useMemo(
    () => parts.some((p) => p.part.type === ContentTypes.THINK),
    [parts],
  );
  /** A lone call and nothing else has no tree to draw, so it lays out like the
   *  same call without a title: no rail, no indent. Inside a phase the group is
   *  one branch of the phase's tree and keeps its own. */
  const soleCall = count === 1 && !hasReasoning && !withinActivityPhase;

  /** Subagent tool calls get their own label verb ("Running/Ran N agents")
   *  since "Used N tools" reads oddly when the "tools" are actually child
   *  agents. `subagentCount === count` ⇒ the group is 100% subagents. */
  const allSubagents = activitySummary.subagentCount > 0 && activitySummary.subagentCount === count;
  /** Past-tense label once the parent stream is no longer live OR every
   *  child has a terminal signal (output / progress === 1). Without the
   *  `!isSubmitting` branch, a cancelled or errored subagent that never
   *  reached `progress === 1` would leave the header stuck on "Running
   *  N agents" forever — each individual card already renders its own
   *  terminal state ("Cancelled agent", "Agent errored"), so the group
   *  summary needs to match that tense. */
  const subagentsDone = allSubagents && (allCompleted || !isSubmitting);

  /** `ask_user_question` calls form their own category, mirroring subagents:
   *  a homogeneous group reads "Asking/Asked N questions" (never "Used N
   *  tools: ask_user_question") with a question glyph. */
  const allAskQuestions =
    activitySummary.askQuestionCount > 0 && activitySummary.askQuestionCount === count;
  const allTaskChecks =
    activitySummary.taskCheckCount > 0 && activitySummary.taskCheckCount === count;
  /** A detached task keeps the group in the running tense after the response
   *  ends: its handle is the call's output, but the work is still going. */
  const groupDone = (allCompleted || !isSubmitting) && !detachedRunning;
  const isGroupLive = !groupDone;
  /** Only pulse the header icon while a call is actually running: a group
   *  paused solely on a live question is waiting on the reader, whereas a
   *  sibling running or detached background call keeps the pulse. */
  const isIconAnimating = isGroupLive && hasRunningCall;

  /** For a single-tool group, lead with the tool's own (capitalized) label
   *  instead of the generic "Used 1 tool: name", which reads awkwardly. */
  const singleToolIsCode =
    toolEntries[0]?.meta.name != null &&
    parseToolName(toolEntries[0].meta.name, mcpServerNames).friendlyKey === 'com_ui_tool_name_code';
  /** The host's words for that tool, unless the call brought a label of its own. */
  const singleToolWords = useMemo(() => {
    const tool = toolEntries[0]?.meta;
    return tool?.name && tool.label == null ? findLabel(tool.name) : undefined;
  }, [toolEntries, findLabel]);
  const singleToolLabel = useMemo(() => {
    const tool = toolEntries[0]?.meta;
    const raw =
      tool?.label ??
      singleToolWords?.name ??
      getToolDisplayLabel(tool?.name ?? '', localize, mcpServerNames);
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : '';
  }, [toolEntries, singleToolWords, localize, mcpServerNames]);
  /** Inside a sentence, such as "Failed: table list", the host's name stays as it wrote it. */
  const singleToolSubject = singleToolWords?.name ?? singleToolLabel;

  const autoExpand = host.useAutoExpandTools();
  /** A labeled activity block is summarized by its header, so it collapses
   *  even at a single tool call — agent runs are full of one-call batches,
   *  and leaving those expanded defeats the grouping. */
  /** Every group has >= 1 tool; collapse a completed one by default just like
   *  a multi-tool group, so a lone tool-with-thinking group (a skill, say)
   *  stays visually consistent with the larger groups around it. */
  /** A folded-in THINK part only renders inside this body, so auto-collapsing
   *  a completed reasoning-bearing group leaves "Open Thinking Dropdowns by
   *  Default" with no visible effect until the user opens the action group by
   *  hand (on reload the body is not even mounted). */
  const autoCollapse =
    !autoExpand &&
    !hasPendingApproval &&
    !(showThinking && hasReasoning) &&
    allCompleted &&
    (!isSubmitting || labelSettled || followedByAnswer) &&
    (count >= 1 || activityLabelText.length > 0);
  const suppressAutoExpand = withinActivityPhase && !hasPendingApproval && !hasLiveAskPause;
  const reply = useContext(ReplyContext);
  const keysOf = useCallback(
    (items: PartWithIndex[]) =>
      reply == null
        ? []
        : memberKeys(
            reply,
            items.map(({ part }) => part),
            items.map(({ idx }) => idx),
          ),
    [reply],
  );
  /** What the reader chose for this group, or left open inside it. */
  const chosen = reply?.memory.chosen('group', keysOf(parts));
  const recalled =
    chosen ??
    (initialExpansionState?.userOverride === true ? initialExpansionState.isExpanded : undefined);
  const [isExpanded, setIsExpanded] = useState(
    recalled ?? (autoExpand || (!autoCollapse && !suppressAutoExpand)),
  );
  const [userOverride, setUserOverride] = useState(recalled != null);
  // Both live and settled phases already own the disclosure, focus and failure action.
  const flattenGroup =
    parentPhaseOwnsFailurePill ||
    withinActivityPhase ||
    (generatedPhaseLabel && count === 1 && !(userOverride && !isExpanded));
  /** A shown title names a lone call in place of the call's own row. A group without its header
   *  names nothing, unless the phase above it was named for this very call. */
  const loneTitled = count === 1 && !hasReasoning && (!flattenGroup || generatedPhaseLabel);
  const [shouldRenderBody, setShouldRenderBody] = useState(isExpanded);
  useFoldPath(rootRef, flattenGroup || shouldRenderBody);
  const previousIsExpandedRef = useRef(isExpanded);
  const { style: expandStyle, ref: expandRef } = useExpandCollapse(flattenGroup || isExpanded);
  const notifyLayoutChange = useCallback(() => {
    cancelLayoutReconcileRef.current?.();
    cancelLayoutReconcileRef.current = scheduleMessageContentLayoutReconcile(rootRef.current);
  }, []);

  useEffect(
    () => () => {
      cancelLayoutReconcileRef.current?.();
    },
    [],
  );

  useEffect(() => {
    const wasExpanded = previousIsExpandedRef.current;
    previousIsExpandedRef.current = isExpanded;
    if (wasExpanded && !isExpanded) {
      notifyLayoutChange();
    }
  }, [isExpanded, notifyLayoutChange]);

  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  /** A call the reader had opened joins this group: it stays in sight. */
  useEffect(() => {
    if (chosen === true && !userOverride) {
      setShouldRenderBody(true);
      setIsExpanded(true);
    }
  }, [chosen, userOverride]);

  useEffect(() => {
    if (!flattenGroup && autoCollapse && !userOverride && chosenRef.current !== true) {
      /** A row that held focus goes inert with the collapse, so focus moves to
       *  the header first rather than falling to the document. */
      const header = headerRef.current?.querySelector<HTMLElement>('button');
      const active = document.activeElement;
      if (
        header != null &&
        active != null &&
        active !== header &&
        rootRef.current?.contains(active) === true &&
        !headerRef.current?.contains(active)
      ) {
        header.focus();
      }
      setIsExpanded(false);
    }
  }, [autoCollapse, userOverride, flattenGroup]);

  const report = useContext(DisclosureReportContext);
  /** Read when told, so the rows inside keep the same `onToolExpand` while the group opens and
   *  while a run streams: every update of the message passes a new `onExpansionChange`. */
  const held = useRef({ parts, isExpanded, onExpansionChange });
  held.current = { parts, isExpanded, onExpansionChange };
  const handleToggle = useCallback(() => {
    const nextExpanded = !isExpanded;
    setUserOverride(true);
    if (nextExpanded) {
      setShouldRenderBody(true);
    }
    setIsExpanded(nextExpanded);
    reply?.memory.choose('group', keysOf(held.current.parts), nextExpanded);
    held.current.onExpansionChange?.({ isExpanded: nextExpanded, userOverride: true });
    report?.({
      kind: 'group',
      open: nextExpanded,
      parts: held.current.parts.map(({ part }) => part),
    });
  }, [isExpanded, report, reply, keysOf]);

  /** The rail stays drawn while the panel animates shut, so a second click on
   *  it must not reopen what the first one closed. */
  const handleRailCollapse = useCallback(() => {
    if (!isExpanded) {
      return;
    }
    revealFoldHeader(rootRef.current, headerRef.current, phaseHeader?.header.current);
    handleToggle();
  }, [isExpanded, handleToggle, phaseHeader]);

  const handleToolExpand = useCallback(() => {
    setUserOverride(true);
    setShouldRenderBody(true);
    setIsExpanded(true);
    reply?.memory.choose('group', keysOf(held.current.parts), true);
    held.current.onExpansionChange?.({ isExpanded: true, userOverride: true });
    if (!held.current.isExpanded) {
      report?.({ kind: 'group', open: true, parts: held.current.parts.map(({ part }) => part) });
    }
  }, [report, reply, keysOf]);

  /** The group relays a request for its failures: from the pill beside its
   *  own header when it stands alone, or from a phase above. Either way it
   *  opens, then issues the request to its rows once they are mounted — a
   *  request passed straight through would reach rows that do not exist yet. */
  const { value: revealValue, requestReveal } = useFailedRevealTrigger(
    flattenGroup || (isExpanded && shouldRenderBody),
  );
  const handleRevealFailed = useCallback(() => {
    handleToolExpand();
    requestReveal();
  }, [handleToolExpand, requestReveal]);
  useFailedReveal(activitySummary.failedCount > 0, handleRevealFailed);

  const handleTransitionEnd = useCallback(
    (event: React.TransitionEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) {
        return;
      }
      if (isExpanded) {
        return;
      }
      if (hasPendingApproval) {
        // Approval controls own unsent local form state. Keep unresolved cards
        // mounted (the collapsed panel is inert/hidden) so collapsing a batch
        // cannot erase decisions the reviewer already made.
        retainedForPendingApprovalRef.current = true;
        return;
      }
      retainedForPendingApprovalRef.current = false;
      setShouldRenderBody(false);
      notifyLayoutChange();
    },
    [hasPendingApproval, isExpanded, notifyLayoutChange],
  );

  useEffect(() => {
    if (isExpanded) {
      retainedForPendingApprovalRef.current = false;
      return;
    }
    if (!hasPendingApproval && retainedForPendingApprovalRef.current) {
      // A completed collapse transition retained this body only to preserve
      // approval form state. Release it once the last approval resolves.
      retainedForPendingApprovalRef.current = false;
      setShouldRenderBody(false);
      notifyLayoutChange();
    }
  }, [hasPendingApproval, isExpanded, notifyLayoutChange]);

  const searchCount = activitySummary.webSearchCount + activitySummary.fileSearchCount;
  const searchesOnly = count > 0 && searchCount === count;

  /** Outcome-first header verb. Homogeneous searches, subagents, and questions
   *  read as the activity the assistant performed. Mixed implementation-level
   *  tool calls fall back to the user-facing concept of "actions". */
  const resolveGroupLabel = (): string => {
    if (isGroupLive && preparingCount > 0 && executingCount === 0) {
      /** A batch of subagents being written reads as the agents it is about to start. */
      if (allSubagents) {
        return count === 1
          ? localize('com_ui_starting_one_subagent')
          : localize('com_ui_starting_n_subagents', { 0: String(count) });
      }
      if (count === 1) {
        return singleToolLabel
          ? localize('com_ui_tool_preparing', { 0: singleToolSubject })
          : localize('com_ui_preparing_action');
      }
      return localize(
        preparingCount === 1 ? 'com_ui_preparing_one_action' : 'com_ui_preparing_n_actions',
        { 0: String(preparingCount) },
      );
    }
    /** No verb below holds for a call that never ran, so the header only counts them. */
    if (groupDone && activitySummary.notRunCount > 0) {
      return count === 1
        ? localize('com_ui_not_run_subject', {
            0: singleToolSubject || localize('com_ui_tool_call'),
          })
        : localize('com_ui_n_actions', { 0: String(count) });
    }
    if (allSubagents) {
      if (count === 1) {
        return localize(subagentsDone ? 'com_ui_subagent_complete' : 'com_ui_subagent_running');
      }
      return subagentsDone
        ? localize('com_ui_ran_n_agents', { 0: String(count) })
        : localize('com_ui_running_n_agents', { 0: String(count) });
    }
    if (allAskQuestions) {
      if (count === 1) {
        return localize(groupDone ? 'com_ui_asked_one_question' : 'com_ui_asking_one_question');
      }
      return groupDone
        ? localize('com_ui_asked_n_questions', { 0: String(count) })
        : localize('com_ui_asking_n_questions', { 0: String(count) });
    }
    if (allTaskChecks) {
      return localize(
        groupDone ? 'com_ui_background_tasks_checked' : 'com_ui_background_tasks_checking',
      );
    }
    if (activitySummary.webSearchCount === count) {
      return localize(groupDone ? 'com_ui_web_searched' : 'com_ui_web_searching');
    }
    if (activitySummary.fileSearchCount === count) {
      return localize(groupDone ? 'com_ui_retrieved_files' : 'com_ui_searching_files');
    }
    if (searchesOnly) {
      return localize(
        groupDone ? 'com_ui_searched_web_and_files' : 'com_ui_searching_web_and_files',
      );
    }
    if (count === 1) {
      /** A bare "Code" reads as a category, not as what the call is doing, so
       *  the code tool says the verb its live row says, and so does a tool the
       *  host has words for. Other tools already name an action ("Create File"). */
      if (singleToolLabel && (singleToolIsCode || singleToolWords)) {
        /** Only a success signal earns "Ran": a detached task's output is its
         *  handle, a stopped or failed call did not run to the end, and a
         *  legacy record that was cut off has no output to show for it. */
        const only = toolEntries[0]?.meta;
        const rawCall = parts.find(({ part }) => part.type === ContentTypes.TOOL_CALL)?.part;
        const legacyCall =
          rawCall?.type === ContentTypes.TOOL_CALL
            ? (rawCall[ContentTypes.TOOL_CALL] as { runStepStatus?: unknown; progress?: number })
            : undefined;
        /** The card infers a stop from a legacy record with no step status whose
         *  progress never reached 1 once the stream is over, and `Part` supplies
         *  0.1 when the field is absent; the metadata does not. */
        const interrupted =
          !isSubmitting && legacyCall?.runStepStatus == null && (legacyCall?.progress ?? 0.1) < 1;
        if (only?.failed) {
          return localize('com_ui_failed_subject', { 0: singleToolSubject });
        }
        if (only?.cancelled || interrupted) {
          return localize('com_ui_cancelled');
        }
        if (!groupDone) {
          return singleToolWords?.running ?? localize('com_ui_running_var', { 0: singleToolLabel });
        }
        if (!only?.hasOutput) {
          return singleToolLabel;
        }
        return (
          singleToolWords?.completed ??
          localize('com_ui_completed_function', { 0: singleToolLabel })
        );
      }
      return singleToolLabel || localize('com_ui_used_one_tool');
    }
    if (!groupDone) {
      return localize('com_ui_running_n_actions', { 0: String(count) });
    }
    return localize(
      activitySummary.unreportedCount > 0 ? 'com_ui_n_actions' : 'com_ui_ran_n_actions',
      { 0: String(count) },
    );
  };
  const waitingCount = pendingCount + pausedAskCount;
  const waiting = isSubmitting && waitingCount > 0 && !hasRunningCall;
  const title = activityLabelText.length > 0 ? activityLabelText : resolveGroupLabel();
  const groupLabel = waiting ? waitingLabel(localize, ran, waitingCount) : title;
  const groupDetailParts: string[] = [];
  if (searchesOnly && count > 1) {
    groupDetailParts.push(localize('com_ui_n_searches', { 0: String(count) }));
  } else if (allTaskChecks && count > 1) {
    groupDetailParts.push(localize('com_ui_background_tasks_n_checks', { 0: String(count) }));
  } else if (!allSubagents && !allAskQuestions && count > 1) {
    groupDetailParts.push(activitySummary.toolNameSummary);
  }
  const failedNote =
    activitySummary.failedCount > 0
      ? localize('com_ui_n_of_n_actions_failed', {
          0: String(activitySummary.failedCount),
          1: String(count),
        })
      : '';
  if (failedNote !== '') {
    groupDetailParts.push(failedNote);
  }
  /** A stopped action is settled but not successful, and its only other notice
   *  lives inside the panel the group is about to collapse, so the header has
   *  to say so. */
  const cancelledNote =
    activitySummary.cancelledCount > 0
      ? localize(
          activitySummary.cancelledCount === 1
            ? 'com_ui_one_action_cancelled'
            : 'com_ui_n_actions_cancelled',
          { 0: String(activitySummary.cancelledCount) },
        )
      : '';
  if (cancelledNote !== '') {
    groupDetailParts.push(cancelledNote);
  }
  /** The label of a lone call says so, unless it was written for it. */
  const notRunNote =
    activitySummary.notRunCount > 0 && (count > 1 || activityLabelText.length > 0)
      ? localize('com_ui_n_actions_not_run', { 0: String(activitySummary.notRunCount) })
      : '';
  if (notRunNote !== '') {
    groupDetailParts.push(notRunNote);
  }
  /** A lone call says so on its own row, so its header adds no count. */
  const emptyNote =
    count > 1 && activitySummary.emptyCount > 0
      ? localize('com_ui_n_actions_empty', { 0: String(activitySummary.emptyCount) })
      : '';
  if (emptyNote !== '') {
    groupDetailParts.push(emptyNote);
  }
  if (groupDone && count > 1 && activitySummary.unreportedCount > 0) {
    groupDetailParts.push(
      localize(
        activitySummary.unreportedCount === 1
          ? 'com_ui_one_action_unreported'
          : 'com_ui_n_actions_unreported',
        { 0: String(activitySummary.unreportedCount) },
      ),
    );
  }
  const groupDetail = groupDetailParts.filter(Boolean).join(', ');
  const { doubtfulCount } = activitySummary;
  const groupAriaLabel = [
    groupLabel,
    groupDetail,
    doubtfulCount > 0 && localize('com_ui_rating_look_label', { 0: String(doubtfulCount) }),
    hasReasoning && localize('com_ui_thoughts'),
  ]
    .filter(Boolean)
    .join(', ');
  /** Never cut. In the order of the phase header. */
  const headerNotes = [cancelledNote, emptyNote, notRunNote].filter(Boolean);
  const visibleGroupDetail = groupDetailParts
    .filter((part) => part && part !== failedNote && !headerNotes.includes(part))
    .join(', ');
  const headerNote = headerNotes.join(', ');
  /** Single category glyph for homogeneous groups (else StackedToolIcons). */
  let CategoryIcon = ListChecks;
  if (allSubagents) {
    CategoryIcon = Users;
  } else if (allAskQuestions) {
    CategoryIcon = MessageCircleQuestion;
  }
  const recoveredAttempt =
    recovered.size > 0 &&
    parts.some(
      ({ part }) =>
        part.type === ContentTypes.TOOL_CALL &&
        part.tool_call?.id != null &&
        recovered.has(part.tool_call.id),
    );
  const partialMarkerFallback =
    !recoveredAttempt &&
    activityLabel?.status === 'partial' &&
    (activitySummary.failedCount === 0 || activitySummary.failedCount >= count);
  const iconStatus = activityFailed
    ? 'failed'
    : getOutcomeStatus({
        failed: activitySummary.failedCount,
        cancelled: activitySummary.cancelledCount,
        total: count,
      });

  const hasPendingAuthRequest = useMemo(
    () => parts.some(({ part }) => hasPendingAuthInPart(part)),
    [parts],
  );

  useEffect(() => {
    if (hasActiveToolCall && !userOverride && !suppressAutoExpand) {
      setShouldRenderBody(true);
      setIsExpanded(true);
    }
  }, [hasActiveToolCall, userOverride, suppressAutoExpand]);

  const [firstKey] = keysOf(parts.slice(0, 1));
  const setRoot = useKeptFocus(firstKey == null ? undefined : `group:${firstKey}`, rootRef, () =>
    keysOf(held.current.parts),
  );

  return (
    <HeaderActionSlotContext.Provider value={flattenGroup ? parentActionSlot : actionSlot}>
      <div className="mt-1 mb-2" ref={setRoot} data-fold-root={flattenGroup ? undefined : ''}>
        <ToolGroupHeader
          label={
            isGroupLive &&
            count > 1 &&
            executingCount > 0 &&
            !allAskQuestions &&
            !allSubagents &&
            !searchesOnly &&
            !activityLabelText
              ? `${localize('com_ui_background_tasks_running')} ${executingCount}`
              : groupLabel
          }
          detail={visibleGroupDetail}
          note={headerNote}
          doubt={doubtfulCount > 0 && <DoubtCount count={doubtfulCount} />}
          ariaLabel={groupAriaLabel}
          expanded={isExpanded}
          hidden={flattenGroup}
          animate={smoothStreaming}
          hover={railHover}
          headerRef={headerRef}
          actionSlotRef={setActionSlot}
          suggestion={
            !flattenGroup &&
            !isExpanded &&
            activitySummary.failedCount > 0 && <Fix parts={toolEntries.map(({ part }) => part)} />
          }
          onToggle={handleToggle}
          failure={
            !withinActivityPhase && !parentPhaseOwnsFailurePill
              ? { count: activitySummary.failedCount, total: count, onReveal: handleRevealFailed }
              : undefined
          }
          glyph={
            <>
              {partialMarkerFallback && (
                <TriangleAlert className="text-status-warning size-4 shrink-0" aria-hidden="true" />
              )}
              {!partialMarkerFallback &&
                (iconStatus == null && (allSubagents || allAskQuestions || allTaskChecks) ? (
                  /** Homogeneous categories keep the same glyph as their individual
                   *  cards instead of stacking identical tool icons. */
                  <div
                    className={cn(
                      ROW_GLYPH_SLOT,
                      'text-text-secondary',
                      isIconAnimating && 'text-text-primary animate-pulse',
                    )}
                    aria-hidden="true"
                  >
                    <CategoryIcon size={14} />
                  </div>
                ) : (
                  <div className={ROW_GLYPH_SLOT} aria-hidden="true">
                    <StackedToolIcons
                      toolNames={iconToolNames}
                      mcpIconMap={mcpIconMap}
                      mcpServerNames={mcpServerNames}
                      maxIcons={4}
                      sourceDomains={sourceDomains}
                      status={iconStatus}
                      isAnimating={isIconAnimating}
                    />
                  </div>
                ))}
            </>
          }
        />
        <div
          className={flattenGroup ? undefined : 'tool-call-expand'}
          style={
            flattenGroup
              ? undefined
              : ({
                  '--tool-expand-rows': expandStyle.gridTemplateRows,
                  '--tool-expand-opacity': expandStyle.opacity,
                  '--tool-expand-transition': expandStyle.transition,
                } as CSSProperties)
          }
          onTransitionEnd={handleTransitionEnd}
          aria-hidden={!flattenGroup && !isExpanded}
          data-testid="tool-call-group-panel"
        >
          {(flattenGroup || shouldRenderBody) && (
            <div
              className={cn(
                'min-h-0 overflow-hidden',
                !flattenGroup && !soleCall && FOLD_RAIL_CLASSES,
              )}
              ref={expandRef}
              data-fold-panel={flattenGroup ? undefined : ''}
            >
              {!flattenGroup && !soleCall && (
                <FoldRail
                  hover={railHover}
                  expanded={isExpanded && (phaseHeader?.expanded ?? true)}
                  onCollapse={handleRailCollapse}
                />
              )}
              <ToolAuthWarningContext.Provider value>
                <FailedRevealContext.Provider value={revealValue}>
                  <GeneratedToolLabelContext.Provider
                    value={loneTitled && (activityLabelText.length > 0 || generatedPhaseLabel)}
                  >
                    <LoneGroupContext.Provider value={loneTitled}>
                      <SoleToolContext.Provider value={!hasReasoning && (phaseSole ?? count === 1)}>
                        <ToolGroupBody
                          parts={parts}
                          isSubmitting={isSubmitting}
                          isLast={isLast}
                          showThinking={showThinking}
                          smoothStreaming={smoothStreaming}
                          lastContentIdx={lastContentIdx}
                          thinkingLabel={localize('com_ui_thinking')}
                          thoughtsLabel={localize('com_ui_thoughts')}
                          renderPart={renderPart}
                          onToolExpand={handleToolExpand}
                        />
                      </SoleToolContext.Provider>
                    </LoneGroupContext.Provider>
                  </GeneratedToolLabelContext.Provider>
                </FailedRevealContext.Provider>
              </ToolAuthWarningContext.Provider>
              {hasPendingAuthRequest && <ToolAuthWarning className="mt-2.5 mb-1" />}
            </div>
          )}
        </div>
        {groupAttachments && groupAttachments.length > 0 && (
          <>
            <SearchVerticals attachments={groupAttachments} />
            <AttachmentGroup attachments={groupAttachments} />
            {renderAppViews?.(groupAttachments)}
          </>
        )}
      </div>
    </HeaderActionSlotContext.Provider>
  );
}
