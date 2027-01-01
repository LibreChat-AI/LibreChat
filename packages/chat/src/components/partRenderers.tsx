import { useLocalize } from '@librechat/client';
import {
  Tools,
  Constants,
  ContentTypes,
  A2A_STEP_TOOL,
  A2A_FILES_TOOL,
  ToolCallTypes,
  WORKSPACE_INTERRUPTED_NOTICE,
  WORKSPACE_QUARANTINED_NOTICE,
  isActionTool,
  isArtifactLocked,
  isArtifactIncluded,
  imageGenTools,
  hasToolCallErrorPrefix,
  stripToolCallErrorPrefix,
  isOpaqueReasoning,
  isImageVisionTool,
  hasToolCallPreview,
  getToolCallPreviewRevision,
  getPendingToolInput,
  getPendingToolApproval,
} from 'librechat-data-provider';
import type { PartMetadata, TMessageContentParts } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type {
  PartRenderer,
  ToolRenderer,
  AgentToolCall,
  PartRenderers,
  ToolRenderProps,
} from './partTypes';
import type { PauseLabel } from '../react/parts/pause';
import {
  AttachmentGroup,
  getDroppedFileReasonKey,
  isDroppedFileAttachment,
} from './parts/Attachment';
import { getActivityLabelPart, getActivityLabelText } from '../core/parts/activityLabels';
import { HostedQuestion, HostedToolApproval, HostedToolInput } from './approval/hosted';
import { getAskUserQuestionPart, getSubmittedAskAnswer } from '../core/parts/questions';
import { AGENT_STYLE_TOOLS, isBashProgrammaticToolCall } from '../core/parts/routing';
import Reasoning, { ReasoningMarker } from './parts/Reasoning';
import BackgroundTaskCall from './parts/BackgroundTaskCall';
import FileAuthoringCall from './parts/FileAuthoringCall';
import { getCachedPreview } from '../core/previewCache';
import { awaitingRefusal } from '../react/parts/pause';
import { useToolInputs } from '../react/parts/inputs';
import { ToolPreparation } from './parts/preparation';
import LockedArtifact from './parts/LockedArtifact';
import AskUserQuestionCall from './parts/ask/Call';
import { getPartKeyIndex } from '../core/content';
import { WebSearchCall } from './parts/WebSearch';
import ErrorMessage from './errors/ErrorMessage';
import { isNotRun } from '../core/parts/outcome';
import ReadFileCall from './parts/ReadFileCall';
import SubagentCall from './parts/SubagentCall';
import AgentHandoff from './parts/AgentHandoff';
import ArtifactCall from './parts/ArtifactCall';
import { ReadLink } from './parts/ArtifactLink';
import { isError } from '../core/parts/output';
import RetrievalCall from './parts/Retrieval';
import ExecuteCode from './parts/ExecuteCode';
import CodeAnalyze from './parts/CodeAnalyze';
import MemoryCall from './parts/MemoryCall';
import RemoteStep from './parts/RemoteStep';
import SkillCall from './parts/SkillCall';
import SteerPart from './parts/SteerPart';
import Container from './parts/Container';
import ImageGen from './parts/ImageGen';
import ToolCall from './parts/ToolCall';
import BashCall from './parts/BashCall';
import AgentUpdate from './AgentUpdate';
import EmptyText from './EmptyText';
import Image from './parts/Image';
import Summary from './Summary';
import Text from './Text';

const isFailedImageCall = (
  output: string | null | undefined,
  runStepStatus: PartMetadata['runStepStatus'],
): boolean =>
  runStepStatus !== 'cancelled' &&
  (runStepStatus === 'failed' || (typeof output === 'string' && isError(output)));

const renderExecuteCode: ToolRenderer = ({
  toolCall,
  toolCallId,
  attachments,
  isSubmitting,
  hideAttachments,
  onToolExpand,
}) => (
  <ExecuteCode
    stepId={toolCall.stepId}
    attachments={attachments}
    isSubmitting={isSubmitting}
    runStepStatus={toolCall.runStepStatus}
    runStepDurationMs={toolCall.runStepDurationMs}
    backgrounded={toolCall.backgrounded}
    backgroundCancelled={toolCall.backgroundTask?.cancelled === true}
    output={toolCall.output ?? ''}
    initialProgress={toolCall.progress ?? 0.1}
    args={toolCall.args}
    hideAttachments={hideAttachments}
    onExpand={onToolExpand}
    toolCallId={toolCallId}
  />
);

const renderImageGen: ToolRenderer = ({
  toolCall,
  attachments,
  isSubmitting,
  isLast,
  hideAttachments,
  onToolExpand,
}) => {
  if (isFailedImageCall(toolCall.output, toolCall.runStepStatus)) {
    return (
      <ToolCall
        stepId={toolCall.stepId}
        name={toolCall.name}
        args={toolCall.args ?? ''}
        output={toolCall.output}
        initialProgress={toolCall.progress ?? 0.1}
        isSubmitting={isSubmitting}
        isLast={isLast}
        runStepStatus={toolCall.runStepStatus}
        attachments={attachments}
        hideAttachments={hideAttachments}
        onExpand={onToolExpand}
      />
    );
  }
  return (
    <ImageGen
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      toolName={toolCall.name}
      args={toolCall.args ?? ''}
      output={toolCall.output ?? ''}
      attachments={attachments}
      hideAttachments={hideAttachments}
    />
  );
};

const renderMemory =
  (toolName: 'set_memory' | 'delete_memory'): ToolRenderer =>
  ({ toolCall, attachments, isSubmitting, hideAttachments, onToolExpand }) => (
    <MemoryCall
      toolName={toolName}
      args={toolCall.args}
      output={toolCall.output ?? ''}
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      runStepDurationMs={toolCall.runStepDurationMs}
      attachments={attachments}
      hideAttachments={hideAttachments}
      onExpand={onToolExpand}
    />
  );

const renderFileAuthoring =
  (toolName: 'create_file' | 'edit_file'): ToolRenderer =>
  ({ toolCall, attachments, isSubmitting, hideAttachments, onToolExpand }) => (
    <FileAuthoringCall
      toolCallId={toolCall.id}
      toolName={toolName}
      args={toolCall.args}
      output={toolCall.output ?? ''}
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      attachments={attachments}
      hideAttachments={hideAttachments}
      skillLearning={toolCall.skillLearning}
      onExpand={onToolExpand}
    />
  );

const renderArtifact =
  (toolName: 'create_artifact' | 'update_artifact'): ToolRenderer =>
  ({ toolCall, isSubmitting, hideAttachments, onToolExpand }) => (
    <ArtifactCall
      callId={toolCall.id}
      toolName={toolName}
      args={toolCall.args}
      output={toolCall.output ?? ''}
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      hideLink={hideAttachments}
      onExpand={onToolExpand}
    />
  );

/** A shared chat holds calls of which only the row is left to draw. */
const orLocked =
  (render: ToolRenderer): ToolRenderer =>
  (props) => {
    const { name = '', output, progress, runStepStatus } = props.toolCall;
    return isArtifactLocked(output) || isArtifactIncluded(output) ? (
      <LockedArtifact
        name={name}
        output={output ?? ''}
        initialProgress={progress}
        isSubmitting={props.isSubmitting}
        runStepStatus={runStepStatus}
        hideLink={props.hideAttachments}
      />
    ) : (
      render(props)
    );
  };

const renderRetrieval: ToolRenderer = ({ toolCall, attachments, isSubmitting, onToolExpand }) => (
  <RetrievalCall
    initialProgress={toolCall.progress ?? 0.1}
    isSubmitting={isSubmitting}
    runStepStatus={toolCall.runStepStatus}
    runStepDurationMs={toolCall.runStepDurationMs}
    args={toolCall.args}
    output={toolCall.output ?? undefined}
    attachments={attachments}
    onExpand={onToolExpand}
  />
);

const renderBashProgrammatic: ToolRenderer = ({
  toolCall,
  toolCallId,
  attachments,
  isSubmitting,
  hideAttachments,
  onToolExpand,
}) => (
  <BashCall
    stepId={toolCall.stepId}
    args={toolCall.args}
    output={toolCall.output ?? ''}
    initialProgress={toolCall.progress ?? 0.1}
    isSubmitting={isSubmitting}
    runStepStatus={toolCall.runStepStatus}
    runStepDurationMs={toolCall.runStepDurationMs}
    backgrounded={toolCall.backgrounded}
    backgroundCancelled={toolCall.backgroundTask?.cancelled === true}
    attachments={attachments}
    commandField="code"
    hideAttachments={hideAttachments}
    onExpand={onToolExpand}
    toolCallId={toolCallId}
  />
);

const renderWebSearch: ToolRenderer = ({
  toolCall,
  attachments,
  isSubmitting,
  isLast,
  hideAttachments,
  onToolExpand,
}) => (
  <WebSearchCall
    args={toolCall.args}
    output={toolCall.output ?? ''}
    initialProgress={toolCall.progress ?? 0.1}
    isSubmitting={isSubmitting}
    runStepStatus={toolCall.runStepStatus}
    attachments={attachments}
    hideAttachments={hideAttachments}
    isLast={isLast}
    onExpand={onToolExpand}
  />
);

const renderSubagent: ToolRenderer = ({
  part,
  toolCall,
  attachments,
  isSubmitting,
  hideAttachments,
}) => (
  <SubagentCall
    toolCallId={toolCall.id ?? ''}
    args={toolCall.args}
    output={toolCall.output ?? ''}
    initialProgress={toolCall.progress ?? 0.1}
    isSubmitting={isSubmitting}
    runStepStatus={toolCall.runStepStatus}
    attachments={attachments}
    /** The child's activity the server saved onto the call, so it survives a reload. Runs saved
     *  before that existed have none, and the card falls back to the live progress or the raw
     *  output. */
    persistedContent={(toolCall as { subagent_content?: TMessageContentParts[] }).subagent_content}
    contentPreview={
      hasToolCallPreview(toolCall)
        ? {
            revision: getToolCallPreviewRevision(toolCall),
            stepId: toolCall.stepId,
            agentId: part.agentId,
          }
        : undefined
    }
    subagentIdentity={toolCall.subagentIdentity}
    hideAttachments={hideAttachments}
  />
);

const renderHandoff: ToolRenderer = ({ toolCall }) => (
  <AgentHandoff args={toolCall.args ?? ''} name={toolCall.name || ''} />
);

/** Agent tool cards by tool name; any other name draws the generic card. */
const buildTools = (): Record<string, ToolRenderer> => ({
  [Tools.execute_code]: renderExecuteCode,
  [Constants.PROGRAMMATIC_TOOL_CALLING]: renderExecuteCode,
  [Constants.BASH_PROGRAMMATIC_TOOL_CALLING]: renderExecuteCode,
  image_gen_oai: renderImageGen,
  image_edit_oai: renderImageGen,
  gemini_image_gen: renderImageGen,
  /** Dedicated Q&A record: the generic tool card would label the
   *  interrupt-resolved call "cancelled" and dump raw JSON args. */
  ask_user_question: ({ part, toolCall, isSubmitting, showCursor, onToolExpand }) => (
    <AskUserQuestionCall
      args={toolCall.args}
      output={
        typeof toolCall.output === 'string' && toolCall.output
          ? toolCall.output
          : (getSubmittedAskAnswer(part) ?? '')
      }
      toolCallId={toolCall.id}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      showCursor={showCursor}
      failed={'inputValidationError' in toolCall && toolCall.inputValidationError === true}
      onExpand={onToolExpand}
    />
  ),
  [Constants.CHECK_BACKGROUND_TASK]: ({
    toolCall,
    toolCallId,
    attachments,
    isSubmitting,
    hideAttachments,
    onToolExpand,
  }) => (
    <BackgroundTaskCall
      args={toolCall.args}
      output={toolCall.output ?? ''}
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      runStepDurationMs={toolCall.runStepDurationMs}
      attachments={attachments}
      hideAttachments={hideAttachments}
      onExpand={onToolExpand}
      toolCallId={toolCallId}
    />
  ),
  skill: ({ toolCall, attachments, isSubmitting, hideAttachments, onToolExpand }) => (
    <SkillCall
      args={toolCall.args}
      skillId={toolCall.skillId}
      output={toolCall.output ?? ''}
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      runStepDurationMs={toolCall.runStepDurationMs}
      attachments={attachments}
      hideAttachments={hideAttachments}
      onExpand={onToolExpand}
    />
  ),
  set_memory: renderMemory('set_memory'),
  delete_memory: renderMemory('delete_memory'),
  read_file: ({
    toolCall,
    toolCallId,
    attachments,
    isSubmitting,
    hideAttachments,
    onToolExpand,
  }) => (
    <ReadFileCall
      toolCallId={toolCallId}
      stepId={toolCall.stepId}
      args={toolCall.args}
      output={toolCall.output ?? ''}
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      attachments={attachments}
      hideAttachments={hideAttachments}
      onExpand={onToolExpand}
    />
  ),
  create_artifact: orLocked(renderArtifact('create_artifact')),
  update_artifact: orLocked(renderArtifact('update_artifact')),
  list_artifacts: orLocked((props) => renderDefaultTool(props)),
  inspect_artifact: orLocked((props) => renderDefaultTool(props)),
  read_artifact: orLocked((props) => (
    <>
      {renderDefaultTool(props)}
      {!props.hideAttachments && <ReadLink output={props.toolCall.output ?? ''} />}
    </>
  )),
  create_file: renderFileAuthoring('create_file'),
  edit_file: renderFileAuthoring('edit_file'),
  [Tools.bash_tool]: ({
    toolCall,
    toolCallId,
    attachments,
    isSubmitting,
    hideAttachments,
    onToolExpand,
  }) => (
    <BashCall
      stepId={toolCall.stepId}
      args={toolCall.args}
      output={toolCall.output ?? ''}
      initialProgress={toolCall.progress ?? 0.1}
      isSubmitting={isSubmitting}
      runStepStatus={toolCall.runStepStatus}
      runStepDurationMs={toolCall.runStepDurationMs}
      backgrounded={toolCall.backgrounded}
      backgroundCancelled={toolCall.backgroundTask?.cancelled === true}
      executor={toolCall.executor}
      attachments={attachments}
      hideAttachments={hideAttachments}
      onExpand={onToolExpand}
      toolCallId={toolCallId}
    />
  ),
  file_search: renderRetrieval,
  retrieval: renderRetrieval,
  [Tools.web_search]: renderWebSearch,
  [Constants.SUBAGENT]: renderSubagent,
  [A2A_STEP_TOOL]: ({ part: _part, info: _info, matchInfo: _matchInfo, ...props }) => (
    <RemoteStep {...props} />
  ),
  [A2A_FILES_TOOL]: (props) => <SaveFilesTool {...props} />,
});

/** Localizes the expanded panel of `a2a_files` from its attachments instead of raw server text. */
function SaveFilesTool(props: ToolRenderProps): ReactNode {
  const localize = useLocalize();
  const { attachments } = props;
  const hasStructured =
    attachments != null && attachments.some((attachment) => isDroppedFileAttachment(attachment));
  if (!hasStructured) {
    return renderDefaultTool(props);
  }
  const localizedOutput = attachments
    .map((attachment) => {
      const name = attachment.filename ?? '';
      if (isDroppedFileAttachment(attachment)) {
        return `${name}: ${localize(getDroppedFileReasonKey(attachment.droppedReason))}`;
      }
      return name;
    })
    .filter(Boolean)
    .join('\n');
  return renderDefaultTool({
    ...props,
    toolCall: { ...props.toolCall, output: localizedOutput },
  });
}

const renderDefaultTool: ToolRenderer = ({
  toolCall,
  toolCallId,
  attachments,
  isSubmitting,
  isLast,
  hideAttachments,
  onToolExpand,
  info,
  matchInfo,
}) => (
  <ToolCall
    stepId={toolCall.stepId}
    args={toolCall.args ?? ''}
    name={toolCall.name || ''}
    info={info}
    matchInfo={matchInfo}
    inputs={toolCall.inputs}
    toolCallId={toolCallId}
    output={toolCall.clientToolCall ? toolCall.output : (toolCall.output ?? '')}
    clientToolCall={toolCall.clientToolCall}
    initialProgress={toolCall.progress ?? 0.1}
    isSubmitting={isSubmitting}
    attachments={attachments}
    auth={toolCall.auth}
    isLast={isLast}
    hideAttachments={hideAttachments}
    onExpand={onToolExpand}
    notRun={isNotRun(toolCall)}
    runStepStatus={
      toolCall.backgroundTask?.cancelled === true ? 'cancelled' : toolCall.runStepStatus
    }
    runStepDurationMs={toolCall.runStepDurationMs}
    toolPreparationStartedAt={toolCall.toolPreparationStartedAt}
    toolDispatchedAt={toolCall.toolDispatchedAt}
    toolPreparationDurationMs={toolCall.toolPreparationDurationMs}
    toolExecutionDurationMs={toolCall.toolExecutionDurationMs}
  />
);

/** Calls a name alone cannot route: programmatic bash by its arguments, handoffs by prefix. */
const matchTool = ({ name, args }: AgentToolCall): ToolRenderer | undefined => {
  if (isBashProgrammaticToolCall(name, args)) {
    return renderBashProgrammatic;
  }
  if (name?.startsWith(Constants.LC_TRANSFER_TO_)) {
    return renderHandoff;
  }
  return undefined;
};

/** A paused question is answered in its own card, before the part is routed by type. */
const claim: PartRenderer = ({ part }) => {
  const paused = getAskUserQuestionPart(part);
  if (!paused) {
    return undefined;
  }
  const { actionId, question, questions } = paused.ask_user_question;
  return (
    <HostedQuestion key={actionId} actionId={actionId} question={question} questions={questions} />
  );
};

type NoticeLabel = 'com_ui_code_workspace_quarantined' | 'com_ui_code_workspace_interrupted';

const WORKSPACE_NOTICES: ReadonlyMap<string, NoticeLabel> = new Map([
  [WORKSPACE_QUARANTINED_NOTICE, 'com_ui_code_workspace_quarantined'],
  [WORKSPACE_INTERRUPTED_NOTICE, 'com_ui_code_workspace_interrupted'],
]);
const FEEDBACK_SUFFIX = '\n Please fix your mistakes.';

/**
 * A host notice is the whole message of a failed host tool call, in either envelope the call can
 * persist: the SDK's `Error: …` feedback, or `Error: [tool] tool call failed: …` from a background
 * run. MCP, action and client tools and the steps of a remote agent never carry one, so their
 * output cannot impersonate it.
 */
function workspaceNotice({ name, output, clientToolCall }: AgentToolCall): NoticeLabel | undefined {
  if (clientToolCall || output == null || name == null) return undefined;
  if (name === A2A_STEP_TOOL) return undefined;
  if (name.includes(Constants.mcp_delimiter) || isActionTool(name)) return undefined;
  if (hasToolCallErrorPrefix(output))
    return WORKSPACE_NOTICES.get(stripToolCallErrorPrefix(output));
  if (!output.startsWith('Error: ') || !output.endsWith(FEEDBACK_SUFFIX)) return undefined;
  return WORKSPACE_NOTICES.get(output.slice('Error: '.length, -FEEDBACK_SUFFIX.length));
}

function WorkspaceNotice({ label }: { label: NoticeLabel }) {
  const localize = useLocalize();
  return <p className="text-text-secondary text-sm">{localize(label)}</p>;
}

/**
 * Every agent tool call's card sits in its preparation frame, which shows what the tool is doing
 * before it has anything to report. A call paused for approval or by a question of its tool also
 * gets the controls, whatever card draws it, while it has nothing to show yet.
 */
function ToolFrame({ card, props }: { card: ReactNode; props: ToolRenderProps }): ReactNode {
  const { toolCall, isSubmitting, attachments, hideAttachments } = props;
  const inputs = useToolInputs(toolCall.inputs, toolCall.id ?? '');
  const notice = toolCall.runStepStatus !== 'cancelled' ? workspaceNotice(toolCall) : undefined;
  if (notice != null) {
    card = (
      <>
        <WorkspaceNotice label={notice} />
        {!hideAttachments && attachments && attachments.length > 0 && (
          <AttachmentGroup attachments={attachments} />
        )}
      </>
    );
  }
  const approval = getPendingToolApproval(toolCall);
  const input = getPendingToolInput({ ...toolCall, inputs });
  let pause: PauseLabel | undefined;
  if (approval != null) {
    pause = 'com_ui_tool_waiting';
  } else if (input != null) {
    pause =
      input.form.questions[0]?.kind === 'link'
        ? 'com_ui_tool_input_waiting'
        : 'com_ui_tool_input_waiting_answer';
  } else if (awaitingRefusal(toolCall)) {
    pause = 'com_ui_tool_input_declined';
  }
  // A live preview of an image, search or helper would show work that has not started yet.
  if (
    pause &&
    isSubmitting &&
    toolCall.runStepStatus == null &&
    (toolCall.name === Tools.web_search ||
      toolCall.name === Constants.SUBAGENT ||
      AGENT_STYLE_TOOLS.has(toolCall.name ?? ''))
  ) {
    card = renderDefaultTool(props);
  }
  const framed = (
    <ToolPreparation call={toolCall} isSubmitting={isSubmitting} pause={pause}>
      {card}
    </ToolPreparation>
  );
  if (approval == null) {
    return input != null && toolCall.runStepStatus == null ? (
      <>
        {framed}
        <HostedToolInput inputs={toolCall.inputs} toolCallId={toolCall.id ?? ''} />
      </>
    ) : (
      framed
    );
  }
  return (
    <>
      {framed}
      <HostedToolApproval
        name={toolCall.name ?? ''}
        approval={approval}
        toolCallId={toolCall.id ?? ''}
        args={toolCall.args}
      />
    </>
  );
}

const wrapTool = (card: ReactNode, props: ToolRenderProps): ReactNode => (
  <ToolFrame card={card} props={props} />
);

/** Historical tool call shapes: code interpreter, retrieval, and function calls. */
const renderHistoricalToolCall: PartRenderers['parts'][ContentTypes.TOOL_CALL] = ({
  part,
  attachments,
  isSubmitting,
  isLast,
  showCursor,
  isCreatedByUser,
  hideAttachments,
  onToolExpand,
}) => {
  const toolCall = part[ContentTypes.TOOL_CALL];
  if (toolCall.type === ToolCallTypes.CODE_INTERPRETER) {
    const code_interpreter = toolCall[ToolCallTypes.CODE_INTERPRETER];
    return (
      <CodeAnalyze
        initialProgress={toolCall.progress ?? 0.1}
        code={code_interpreter.input}
        outputs={code_interpreter.outputs ?? []}
        onExpand={onToolExpand}
      />
    );
  } else if (
    toolCall.type === ToolCallTypes.RETRIEVAL ||
    toolCall.type === ToolCallTypes.FILE_SEARCH
  ) {
    return (
      <RetrievalCall
        initialProgress={toolCall.progress ?? 0.1}
        isSubmitting={isSubmitting}
        runStepStatus={toolCall.runStepStatus}
        runStepDurationMs={toolCall.runStepDurationMs}
        output={(toolCall as { output?: string }).output}
        attachments={attachments}
        onExpand={onToolExpand}
      />
    );
  } else if (
    toolCall.type === ToolCallTypes.FUNCTION &&
    ToolCallTypes.FUNCTION in toolCall &&
    imageGenTools.has(toolCall.function.name)
  ) {
    if (isFailedImageCall(toolCall.function.output, toolCall.runStepStatus)) {
      return (
        <ToolCall
          name={toolCall.function.name}
          args={toolCall.function.arguments as string}
          output={toolCall.function.output}
          initialProgress={toolCall.progress ?? 0.1}
          isSubmitting={isSubmitting}
          isLast={isLast}
          runStepStatus={toolCall.runStepStatus}
          attachments={attachments}
          hideAttachments={hideAttachments}
          onExpand={onToolExpand}
        />
      );
    }
    return (
      <ToolPreparation
        call={{
          args: toolCall.function.arguments as string,
          name: toolCall.function.name,
          output: toolCall.function.output,
          progress: toolCall.progress,
          runStepStatus: toolCall.runStepStatus,
          toolPreparationStartedAt: toolCall.toolPreparationStartedAt,
          toolDispatchedAt: toolCall.toolDispatchedAt,
        }}
        isSubmitting={isSubmitting}
      >
        <ImageGen
          initialProgress={toolCall.progress ?? 0.1}
          args={toolCall.function.arguments as string}
          isSubmitting={isSubmitting}
          runStepStatus={toolCall.runStepStatus}
          toolName={toolCall.function.name}
          output={toolCall.function.output ?? ''}
        />
      </ToolPreparation>
    );
  } else if (toolCall.type === ToolCallTypes.FUNCTION && ToolCallTypes.FUNCTION in toolCall) {
    if (isImageVisionTool(toolCall)) {
      if (isSubmitting && showCursor) {
        return (
          <Container>
            <Text text={''} isCreatedByUser={isCreatedByUser} showCursor={showCursor} />
          </Container>
        );
      }
      return null;
    }

    return (
      <ToolCall
        initialProgress={toolCall.progress ?? 0.1}
        isSubmitting={isSubmitting}
        args={toolCall.function.arguments as string}
        name={toolCall.function.name}
        output={toolCall.function.output}
        runStepStatus={toolCall.runStepStatus}
        runStepDurationMs={toolCall.runStepDurationMs}
        toolPreparationStartedAt={toolCall.toolPreparationStartedAt}
        toolDispatchedAt={toolCall.toolDispatchedAt}
        toolPreparationDurationMs={toolCall.toolPreparationDurationMs}
        toolExecutionDurationMs={toolCall.toolExecutionDurationMs}
        isLast={isLast}
        hideAttachments={hideAttachments}
        onExpand={onToolExpand}
      />
    );
  }
  return null;
};

const build = (): PartRenderers => ({
  parts: {
    [ContentTypes.STEER]: ({ part, isSubmitting }) => (
      <SteerPart
        steer={part[ContentTypes.STEER]}
        files={part.files}
        quotes={part.quotes}
        pluginContext={part.pluginContext}
        steerId={part.steerId}
        createdAt={part.createdAt}
        isSubmitting={isSubmitting}
      />
    ),
    [ContentTypes.ERROR]: ({ part }) => (
      <ErrorMessage
        text={
          part[ContentTypes.ERROR] ??
          (typeof part[ContentTypes.TEXT] === 'string'
            ? part[ContentTypes.TEXT]
            : part.text?.value) ??
          ''
        }
        className="my-2"
      />
    ),
    [ContentTypes.AGENT_UPDATE]: ({ part, isLast, showCursor }) => (
      <>
        <AgentUpdate currentAgentId={part[ContentTypes.AGENT_UPDATE]?.agentId} />
        {isLast && showCursor && (
          <Container>
            <EmptyText />
          </Container>
        )}
      </>
    ),
    [ContentTypes.TEXT]: ({ part, isLast, showCursor, isCreatedByUser }) => {
      const text = typeof part.text === 'string' ? part.text : part.text?.value;

      if (typeof text !== 'string') {
        return null;
      }
      if (part.tool_call_ids != null && !text) {
        return null;
      }
      /** Handle whitespace-only text to avoid layout shift */
      if (text.length > 0 && /^\s*$/.test(text)) {
        /** Show placeholder for whitespace-only last part during streaming */
        if (isLast && showCursor) {
          return (
            <Container>
              <EmptyText />
            </Container>
          );
        }
        /** Skip rendering non-last whitespace-only parts to avoid empty Container */
        if (!isLast) {
          return null;
        }
      }
      return (
        <Container>
          <Text text={text} isCreatedByUser={isCreatedByUser} showCursor={showCursor} />
        </Container>
      );
    },
    [ContentTypes.THINK]: ({ part, partIndex, isLast }) => {
      const reasoning = typeof part.think === 'string' ? part.think : part.think?.value;
      if (typeof reasoning !== 'string') {
        return null;
      }
      if (reasoning.trim() === '' && part.reasoning_unavailable === true) {
        return <ReasoningMarker label={part.reasoning_label} />;
      }
      if (isOpaqueReasoning(reasoning)) {
        return <ReasoningMarker encrypted />;
      }
      return (
        <Reasoning
          partKeyIndex={getPartKeyIndex(part, partIndex ?? 0)}
          reasoning={reasoning}
          isLast={isLast ?? false}
          reasoningLabel={part.reasoning_label}
        />
      );
    },
    [ContentTypes.SUMMARY]: ({ part }) => (
      <Summary
        content={part.content}
        model={part.model}
        provider={part.provider}
        tokenCount={part.tokenCount}
        initiatedBy={part.initiatedBy}
        summarizing={part.summarizing}
        failed={part.failed}
      />
    ),
    /** Orphan label (its block's parts were filtered/hidden): renders as a
     *  standalone line. Labeled blocks normally render via ToolCallGroup,
     *  which consumes the label part as the group header instead. */
    [ContentTypes.ACTIVITY_LABEL]: ({ part }) => {
      const display = getActivityLabelText(getActivityLabelPart(part));
      if (!display) {
        return null;
      }
      const failed = part.status === 'failed' || part.status === 'partial';
      return (
        <div
          className={`my-1 ps-1 text-sm break-words italic ${failed ? 'text-text-warning' : 'text-text-secondary'}`}
        >
          {display}
        </div>
      );
    },
    [ContentTypes.TOOL_CALL]: renderHistoricalToolCall,
    [ContentTypes.IMAGE_FILE]: ({ part, isCreatedByUser }) => {
      const imageFile = part[ContentTypes.IMAGE_FILE];
      const cached = imageFile.file_id ? getCachedPreview(imageFile.file_id) : undefined;
      return (
        <Image
          imagePath={cached ?? imageFile.filepath}
          altText={imageFile.filename ?? 'Uploaded Image'}
          alignRight={isCreatedByUser}
          width={imageFile.width}
          height={imageFile.height}
          fileId={imageFile.file_id}
        />
      );
    },
  },
  tools: buildTools(),
  matchTool,
  defaultTool: renderDefaultTool,
  claim,
  wrapTool,
});

let built: PartRenderers | null = null;

/**
 * How the package draws each kind of part with its own cards. `Part` uses these unless it is
 * given others, and a host extends them with `extendPartRenderers` for what only it can draw:
 * its error card, or a tool of its own.
 *
 * Built on first use and kept. The table is keyed by `librechat-data-provider`'s tool and part
 * names, which a spec that replaces that package leaves undefined while this module loads.
 */
export function partRenderers(): PartRenderers {
  built ??= build();
  return built;
}

/**
 * `base` with a host's own renderers laid over it: `parts`, `tools` and `toolInfo` are merged entry by
 * entry, and every other member replaces the base's. A `wrapTool` that only adds to the base's
 * calls it: `(card, props) => <>{partRenderers().wrapTool?.(card, props)}<Approval /></>`.
 */
export function extendPartRenderers(
  overrides: Partial<PartRenderers>,
  base: PartRenderers = partRenderers(),
): PartRenderers {
  return {
    ...base,
    ...overrides,
    parts: { ...base.parts, ...overrides.parts },
    tools: { ...base.tools, ...overrides.tools },
    toolInfo:
      base.toolInfo || overrides.toolInfo ? { ...base.toolInfo, ...overrides.toolInfo } : undefined,
  };
}
