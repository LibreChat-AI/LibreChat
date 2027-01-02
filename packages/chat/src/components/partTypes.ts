import type { ContentTypes, StoredContentPart, TAttachment } from 'librechat-data-provider';
import type { ComponentType, ReactNode } from 'react';

/** A content part of one type. */
export type ContentPart<T extends ContentTypes = ContentTypes> = Extract<
  StoredContentPart,
  { type: T }
>;

type ToolCallPart = ContentPart<ContentTypes.TOOL_CALL>;
type ToolCallValue = ToolCallPart[ContentTypes.TOOL_CALL];

/** A tool call an agent made, as opposed to historical code, retrieval and function shapes. */
export type AgentToolCall = Extract<ToolCallValue, { args?: unknown }>;

/** What a part renderer receives. */
export type PartRenderProps<P extends StoredContentPart = StoredContentPart> = {
  part: P;
  /** The part's position in its message, from the message context. */
  partIndex: number | undefined;
  isLast?: boolean;
  isSubmitting: boolean;
  showCursor: boolean;
  isCreatedByUser: boolean;
  attachments?: TAttachment[];
  hideAttachments?: boolean;
  onToolExpand?: () => void;
};

/** Draws one part; `null` draws nothing. */
export type PartRenderer<P extends StoredContentPart = StoredContentPart> = (
  props: PartRenderProps<P>,
) => ReactNode;

/** What a tool renderer receives: the part, plus its agent tool call. */
export type ToolRenderProps = PartRenderProps<ToolCallPart> & {
  toolCall: AgentToolCall;
  /** The provider's id for the call, when it has one. */
  toolCallId: string | undefined;
  /** The host's body for this tool's expanded card, from `PartRenderers.toolInfo`. */
  info?: ToolInfo;
  /** Finds that body where no name in `toolInfo` did, from `PartRenderers.matchToolInfo`. */
  matchInfo?: ToolInfoMatcher;
};

/** What a tool card's expanded body draws: the call's arguments and its result. */
export type ToolInfoProps = {
  /** The tool's full name, as in the message: with the server's suffix for an MCP tool. */
  name: string;
  /** The arguments as JSON text, as the card's own parameters view reads them. */
  args: string;
  output?: string | null;
  /** The name without its server. The package's tool card always gives it. */
  functionName?: string;
  /** The MCP server or the action's domain the tool belongs to, when it has one. */
  domain?: string;
  /** Whether the tool call failed, such as when an MCP tool returned `isError: true`. */
  failed?: boolean;
};

/**
 * The expanded body of the package's tool card, in place of its parameters and output. It mounts
 * as a component of its own, so it may hold state; keep each entry the same component across
 * renders, or its state resets.
 */
export type ToolInfo = ComponentType<ToolInfoProps>;

/** What a tool is called and where it comes from, for choosing its body. */
export type ToolInfoMatch = Required<Pick<ToolInfoProps, 'name' | 'functionName'>> &
  Pick<ToolInfoProps, 'domain'>;

/**
 * Picks the body for a tool by what its name alone does not say, such as its server. It runs
 * while the card renders, so return the same component each time, made outside of it.
 */
export type ToolInfoMatcher = (tool: ToolInfoMatch) => ToolInfo | undefined;

/** Draws one agent tool call. */
export type ToolRenderer = (props: ToolRenderProps) => ReactNode;

/**
 * How each kind of part is drawn. `Part` only routes: every visual comes from here, so a host
 * adds a tool card by adding an entry to `tools`, the way an AI SDK app switches on
 * `tool-<name>` parts. The package's own table is `partRenderers()`.
 */
export type PartRenderers = {
  /** Claims a part before it is routed by type, or returns `undefined` to let it through. */
  claim?: PartRenderer;
  /** Parts by content type. A tool call reaches its entry only in historical tool shapes. */
  parts: { [T in ContentTypes]?: PartRenderer<ContentPart<T>> };
  /** Agent tool calls by tool name. */
  tools: Record<string, ToolRenderer>;
  /** Routes the calls a name alone cannot (by arguments, by name prefix); checked first. */
  matchTool?: (toolCall: AgentToolCall) => ToolRenderer | undefined;
  /** Agent tool calls no other entry claims. */
  defaultTool: ToolRenderer;
  /**
   * Bodies for the package's tool card by the tool's full name, which for an MCP tool ends in
   * its server: `run_query_mcp_warehouse`. The card keeps its header, status, expand
   * and attachments and draws this in place of its parameters and output. A tool with an entry
   * in `tools` draws that card instead.
   */
  toolInfo?: Record<string, ToolInfo>;
  /** Bodies for the tools `toolInfo` does not name, such as every tool of one server. */
  matchToolInfo?: ToolInfoMatcher;
  /** Wraps every agent tool call's card, for state shared by all of them. */
  wrapTool?: (card: ReactNode, props: ToolRenderProps) => ReactNode;
};

export type PartProps = Omit<PartRenderProps, 'part' | 'partIndex'> & {
  part?: StoredContentPart;
  /** How to draw each kind of part. Without it, the package's own cards: `partRenderers()`. */
  renderers?: PartRenderers;
};
