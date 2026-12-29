import { memo } from 'react';
import { ContentTypes, ToolCallTypes, resolveDisplayToolCall } from 'librechat-data-provider';
import type { MemoExoticComponent, ReactNode } from 'react';
import type {
  PartProps,
  ContentPart,
  PartRenderer,
  AgentToolCall,
  PartRenderers,
  PartRenderProps,
  ToolRenderProps,
} from './partTypes';
import { getToolMeta, isNotRun, settledStatus } from '../core/parts/outcome';
import { useMessageContext } from '../react/message';
import { partRenderers } from './partRenderers';
import { RatedCall } from './parts/rating';
import { ToolNote } from './parts/note';

type ToolCallPart = ContentPart<ContentTypes.TOOL_CALL>;
type ToolCallValue = ToolCallPart[ContentTypes.TOOL_CALL];

/**
 * A registry entry the host set itself. Tool names and part types come from message data, so a
 * name like `constructor` must not reach a member every object inherits.
 */
const ownEntry = <T,>(
  registry: Partial<Record<string, T>>,
  key: string | undefined,
): T | undefined =>
  key != null && Object.prototype.hasOwnProperty.call(registry, key) ? registry[key] : undefined;

const isAgentToolCall = (toolCall: ToolCallValue): toolCall is AgentToolCall =>
  'args' in toolCall && (!toolCall.type || toolCall.type === ToolCallTypes.TOOL_CALL);

const renderToolCall = (
  renderers: PartRenderers,
  props: PartRenderProps<ToolCallPart>,
): ReactNode => {
  const toolCall = props.part[ContentTypes.TOOL_CALL];
  if (!toolCall) {
    return null;
  }
  if (!isAgentToolCall(toolCall)) {
    return renderers.parts[ContentTypes.TOOL_CALL]?.(props) ?? null;
  }
  /** A dispatcher call renders as the tool it ran. */
  const ranCall = resolveDisplayToolCall(toolCall);
  /** Drawn by the generic card, as the tool's own would present what it never did. */
  const notRun = isNotRun(ranCall);
  const status = notRun ? ranCall.runStepStatus : settledStatus(ranCall);
  const displayCall =
    status === ranCall.runStepStatus ? ranCall : { ...ranCall, runStepStatus: status };
  const toolProps: ToolRenderProps = {
    ...props,
    toolCall: displayCall,
    toolCallId: 'id' in toolCall && typeof toolCall.id === 'string' ? toolCall.id : undefined,
    info: renderers.toolInfo ? ownEntry(renderers.toolInfo, displayCall.name) : undefined,
    matchInfo: renderers.matchToolInfo,
  };
  const render =
    toolCall.clientToolCall || notRun
      ? renderers.defaultTool
      : (renderers.matchTool?.(displayCall) ??
        ownEntry(renderers.tools, displayCall.name) ??
        renderers.defaultTool);
  const card = render(toolProps);
  /** A call that failed, stopped or never ran keeps its own words, and nothing is put on top. */
  const meta =
    toolCall.rating && getToolMeta(props.part, { [displayCall.id ?? '']: props.attachments });
  const rating =
    meta && !meta.failed && !meta.cancelled && !meta.notRun ? toolCall.rating : undefined;
  return (
    <ToolNote name={displayCall.name} cause={displayCall.cause}>
      <RatedCall
        call={toolCall}
        rating={rating}
        name={displayCall.name}
        args={'args' in displayCall ? displayCall.args : undefined}
      >
        {renderers.wrapTool ? renderers.wrapTool(card, toolProps) : card}
      </RatedCall>
    </ToolNote>
  );
};

/** Routes one content part to the renderer for it: the host's when given, else the package's. */
export const Part: MemoExoticComponent<(props: PartProps) => ReactNode> = memo(function Part({
  part,
  renderers = partRenderers(),
  ...rest
}: PartProps) {
  const { partIndex } = useMessageContext();
  if (!part) {
    return null;
  }
  const props: PartRenderProps = { ...rest, part, partIndex };
  const claimed = renderers.claim?.(props);
  if (claimed !== undefined) {
    return claimed;
  }
  if (part.type === ContentTypes.TOOL_CALL) {
    return renderToolCall(renderers, { ...props, part });
  }
  const render = ownEntry(renderers.parts, part.type) as PartRenderer | undefined;
  return render?.(props) ?? null;
});
Part.displayName = 'Part';
