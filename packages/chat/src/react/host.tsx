import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useSetAtom } from 'jotai';
import type {
  AgentDisplay,
  BalanceDisplay,
  EModelEndpoint,
  TFile,
  TMessage,
  TAttachment,
  SearchResultData,
  ToolCallPartParams,
  ToolCallPartResponse,
  StoredContentPart,
  TSkillAppliedStamp,
} from 'librechat-data-provider';
import type { Dispatch, ElementType, ReactNode, RefObject, SetStateAction } from 'react';
import type { UseQueryOptions, QueryObserverResult } from '@tanstack/react-query';
import type { TShowToast } from '@librechat/client';
import type { PluggableList } from 'unified';
import type { ArtifactWriting, LibraryArtifact, SavedArtifacts } from '../core/parts/exhibit';
import type { ApprovalResumeHost, FollowChoiceProps } from './approval';
import type { ErrorEnvironment, ErrorSource } from '../core/errors';
import type { CurrencyConfig } from '../core/usage/format';
import type { ToolLabel } from '../core/parts/toolLabels';
import type { AskCardMode } from './parts/ask';
import type { PtcTrace } from '../core/ptc';
import type { ImageArea } from './area';
import {
  liveAppliedSteerIdsAtom,
  liveAppliedSteerFamily,
  escalatingSteerFamily,
} from './steer/atoms';
import { ptcTraceByToolCallId, ptcTraceKey } from './stream/ptc';
import { sandboxStartingByToolCallId } from './stream/sandbox';
import { useMessageContext } from './message';

/** The message a part renders in, as its host reports it. */
export type MessagePartMessage = {
  /** Id of the message that owns the part, or `''` outside a message. */
  messageId: string;
  /** Whether that message is still generating. */
  isSubmitting?: boolean;
  /** Whether that message is the tail of the active branch. */
  isLatestMessage?: boolean;
  /** Content type of the part after this one, when known. */
  nextType?: string;
  /** Conversation of that message, when it has one. */
  conversationId?: string | null;
  /** Position of the part in the message's content, when it renders one part. */
  partIndex?: number;
};

/** How the viewer prefers user-authored text to display. */
export type MessagePartsUserTextPreferences = {
  /** Whether user-authored text renders as markdown. */
  enableUserMsgMarkdown: boolean;
  /** Whether long user-authored text collapses behind a toggle. */
  collapseLongUserMessages: boolean;
  /** Whether user turns are labeled with the user's name. */
  usernameDisplay: boolean;
};

/** The signed-in user as the parts label it; `undefined` on a public share. */
export type MessagePartsUser =
  | {
      id?: string;
      name?: string;
      username?: string;
      /** The user's own avatar image; without it the icon draws their initials. */
      avatar?: string;
    }
  | undefined;

/** Shows a transient notification. */
export type MessagePartsToast = (toast: TShowToast) => void;

/** What a caller asks the host's content-parts renderer to draw: a message's parts, and the row
 *  state around them. Omitted row fields take an assistant reply's defaults: not the user's,
 *  the last row, and latest while it is submitting. */
export type ContentPartsSlotProps = {
  /** Holes stay where a streaming or parallel index has no part yet; positions are part indexes. */
  content: Array<StoredContentPart | undefined>;
  messageId: string;
  conversationId: string | null;
  attachments?: TAttachment[];
  searchResults?: Record<string, SearchResultData>;
  authorHeader?: ReactNode;
  isSubmitting: boolean;
  showThinking: boolean;
  edit?: boolean;
  enterEdit?: (cancel?: boolean) => void | null | undefined;
  siblingIdx?: number;
  setSiblingIdx?: ((value: number) => void) | null;
  isCreatedByUser?: boolean;
  isLast?: boolean;
  isLatestMessage?: boolean;
  manualSkills?: string[];
  renderOwnerId?: string;
  createdAt?: string | null;
  foldLiveActivity?: boolean;
};

/** Draws a message's content parts for a host; `contentPartsRenderer(slots)` builds one. */
export type ContentPartsRenderer = {
  (props: ContentPartsSlotProps): ReactNode;
  /** It draws UI resources at their markers, so copying a reply leaves the markers out. */
  drawsResources?: boolean;
};

/** Where the calling message is rendered: a public share link, or the reader's own chat. */
export type MessagePartsShare = {
  isSharedConvo?: boolean;
  shareId?: string;
};

/** A skill a call loaded, as the reader's library holds it now. */
export type LoadedSkill = {
  /** The skill's current instructions, which may have changed since the call ran. */
  instructions: string;
  /** Opens the skill in the app. */
  open: () => void;
};

/** How an undo of an automatic skill edit ended: `conflict` when the skill changed since. */
export type SkillUndoResult = 'done' | 'conflict' | 'failed';

/** What the host offers on a skill edit made under learning. */
export type SkillUndo = {
  /** Restores the skill to how it stood before the stamped edit, only while the edit is still the latest. */
  undo: (stamp: TSkillAppliedStamp) => Promise<SkillUndoResult>;
  /** Opens the skill in the app, where its history lists every edit. */
  open: (skillId: string) => void;
};

/** Strings a tool call card asks the host to resolve. Values fill `{0}`-style placeholders. */
export type ToolCallLocalize = (key: string, values?: Record<string, string | number>) => string;

/** App services for a generic tool call card, and its one renderer. */
export type ToolCallChrome = {
  localize: ToolCallLocalize;
  /** Configured MCP server names in the normalized form tool keys use. */
  mcpServerNames: readonly string[];
  /** Icon URL for an MCP server, when the catalog has one. */
  mcpIconUrl: (serverName: string) => string | undefined;
  /** Display name (title) for an MCP server, when the catalog has one. */
  mcpServerTitle?: (serverName: string) => string | undefined;
  /** Words for a tool of an MCP server, said in its row instead of the tool's own name. A tool it
   *  returns nothing for keeps its name. Pass the same function on each render. */
  toolLabel?: (
    toolName: string,
    serverName: string,
    localize: ToolCallLocalize,
  ) => ToolLabel | undefined;
  bindMCPOAuth: (serverName: string) => Promise<unknown>;
  bindActionOAuth: (actionId: string) => Promise<unknown>;
  /** Opens a URL in a new tab. Called synchronously inside the sign-in click. */
  openUrl: (url: string) => void;
  logError: (message: string, error?: unknown) => void;
  /** Draws a call's attachments, for a host with a stack of its own. Without it a card draws the
   *  package's `AttachmentGroup`. */
  renderAttachments?: (attachments: TAttachment[]) => ReactNode;
};

const emptyChrome: ToolCallChrome = {
  localize: (key) => key,
  mcpServerNames: [],
  mcpIconUrl: () => undefined,
  bindMCPOAuth: () => Promise.resolve(undefined),
  bindActionOAuth: () => Promise.resolve(undefined),
  openUrl: () => undefined,
  logError: () => undefined,
  renderAttachments: () => null,
};

/** A chrome that renders nothing and binds nothing. Test hosts that never draw a tool call use it. */
export function emptyToolCallChrome(): ToolCallChrome {
  return emptyChrome;
}

/** A fenced code block the markdown elements ask the host to draw. */
export type MarkdownCodeBlockProps = {
  lang: string;
  codeChildren: ReactNode;
  /** Whether the surface lets its reader run code. A reply does; a prompt or skill preview does not. */
  executable: boolean;
  /** The block's position among the reply's executable blocks, in document order. */
  blockIndex?: number;
};

/** A `mermaid` fence a reply's markdown asks the host to draw. */
export type MarkdownMermaidProps = {
  code: string;
  /** Stable for the fence's position in a message; absent on a preview surface. */
  id?: string;
  /** Whether a diagram that throws while rendering is caught and shown as its source. */
  guarded: boolean;
};

/** A visual that the model wrote as a page of its own, inside a `visual` fence. */
export type MessagePartsVisualProps = {
  /** What the model wrote, with its styles and scripts. It must never become part of the chat's own
   *  page: only a frame that cannot reach the chat or the network may run it. */
  html: string;
  title?: string;
  /** Characters of the whole fence. */
  size: number;
  /** To be called right before the drawing takes its height for the first time: a reader at the end of
   *  the thread then stays there. */
  onSize: () => void;
  /** Its sentence, where it is not drawn, or with `hidden` for screen readers beside the drawing. */
  describe: (hidden: boolean) => ReactNode;
};

/** Loads a stored tool call part; the app's query, or a nested transcript's own. */
export type ToolContentQuery = (
  params: ToolCallPartParams,
  config?: UseQueryOptions<ToolCallPartResponse>,
  revision?: string,
) => QueryObserverResult<ToolCallPartResponse>;

/**
 * What a host adds to the markdown of a reply: syntax of its own and the elements that draw it,
 * such as citations or embedded resources.
 */
export type MarkdownExtensions = {
  /** remark plugins, run after the package's own in the order given. */
  remarkPlugins?: PluggableList;
  /** Elements by node name, for what those plugins produce. One can also replace a package element. */
  elements?: { [nodeType: string]: ElementType };
};

/** What a part asks the host's image renderer to draw: an attached image, opened full size on click. */
export type MessagePartsImageProps = {
  imagePath: string;
  /** Drawn instead when `imagePath` cannot be loaded, as when the browser dropped a local copy. */
  fallbackPath?: string;
  altText: string;
  alignRight?: boolean;
  className?: string;
  width?: number;
  height?: number;
  /** The stored file the picture is, which lets its window offer to edit an area of it. */
  fileId?: string;
  /** A small preview of a fixed height instead of the picture in the width of the text. */
  thumbnail?: boolean;
};

/** A link to a file the run produced, which a markdown `/mnt/data/...` reference resolved to. */
export type MessagePartsFileLinkProps = {
  href: string;
  filename: string;
  file_id?: string;
  user?: string;
  source?: string;
  children: ReactNode;
};

/** What a part asks the host's file preview dialog to show for an attached file. */
export type MessagePartsFilePreviewProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLElement | null>;
  fileName: string;
  fileId?: string;
  filePath?: string;
  fileType?: string;
  fileSource?: string;
  fileSize?: number;
  deliveryPath?: TFile['llmDeliveryPath'];
  /** Retrieval hits carry these so the preview can order pages by relevance. */
  relevance?: number;
  pages?: number[];
  pageRelevance?: Record<number, number>;
};

/** Whether the reader may open the agent builder, as an agent error offers it. */
export type AgentBuilderAccess = {
  /** The reader holds both the use and the create permission for agents. */
  canUseBuilder: boolean;
  /** The reader is an administrator, who may edit any agent. */
  isAdmin: boolean;
};

/** How the deployment shows balances: credits, money in a currency, or a share of the allotment. */
export type MessagePartsBalanceDisplay = { display: BalanceDisplay; currency?: CurrencyConfig };

/** What an error asks the host's key dialog to edit: the reader's own credentials for an endpoint. */
export type SetKeyDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  endpoint: string;
  endpointType?: EModelEndpoint;
  userProvideURL?: boolean | null;
  userProvideAccessKeyId?: boolean;
  userProvideSecretAccessKey?: boolean;
  userProvideSessionToken?: boolean;
  userProvideBearerToken?: boolean;
};

/** The failure a host's recovery actions are drawn for. */
export type ErrorActionsProps = {
  /** The failed turn's text as persisted. */
  text: string;
  /** The failed message, when the caller has it; an error part reads it from its context. */
  messageId?: string;
  /** The refused user turn when the error sits on the held-send card rather than in `messages`. */
  failedTurn?: TMessage;
};

/** The host's panel for artifacts of the library, as the rows that open it drive it. */
export type ExhibitPanel = {
  /** What is on display, if anything: one version of one artifact. */
  current: Pick<LibraryArtifact, 'artifactId' | 'version'> | null;
  /** What calls of the reply around have saved before they answered, by the id of the call. */
  saved?: SavedArtifacts;
  /** Shows an artifact because the reader asked for it. */
  open: (artifact: LibraryArtifact) => void;
  close: () => void;
  /** Told when a call of the reply being written has published; the host decides what to show. */
  offer: (artifact: LibraryArtifact) => void;
  /** Told of a call of that reply that is writing an artifact, each time more of it has arrived. */
  follow?: (writing: ArtifactWriting) => void;
  /** Told when that call is over. What it published, if anything, is offered after this. */
  settle?: (callId: string) => void;
};

/** What a part asks the host's markdown renderer to draw. */
export type MessagePartsMarkdownProps = {
  /** The markdown source. */
  content: string;
  /** `full` for assistant text, `lite` for user-authored text rendered as markdown. */
  variant: 'full' | 'lite';
  /** Whether the text belongs to the tail of the active branch. */
  isLatestMessage: boolean;
  /** `false` draws code blocks without run controls, for text that is shown and never run. */
  codeExecution?: boolean;
};

/**
 * Everything the message part components read from the app, supplied by the view that renders
 * them through `MessagePartsHostProvider`. Members are hooks, called unconditionally by the parts
 * that need them, so keyed reads subscribe to one key only; `render*` members are slots that return
 * the app's own elements, for renderers too large to move (markdown) or owned elsewhere (icons).
 * A host must stay the same object for
 * the life of the tree it wraps. Setters are typed as React dispatchers, so
 * the contract names no state library.
 *
 * An app writes only the members it has something for and builds the rest with
 * `createMessagePartsHost`; with no host at all the parts read the package's own.
 *
 * It is an interface so an app can declare the members of parts it has not handed to this
 * package yet, by augmenting `@librechat/chat/react`.
 */
export interface MessagePartsHost {
  /** The message the calling part renders in. */
  useMessage: () => MessagePartMessage;
  /** Renders markdown, for a host with a renderer of its own. Without it a part draws the
   *  package's `Markdown`, or `MarkdownLite` for the `lite` variant. */
  renderMarkdown?: (props: MessagePartsMarkdownProps) => ReactNode;
  /**
   * Renders plain text while it is still streaming, so a reasoning stream can fade its words in.
   * Absent, the part shows the text as it is.
   */
  renderStreamingText?: (text: string) => ReactNode;
  /** Renders an attached image, for a host with a viewer of its own. Without it a part draws the
   *  package's `Image`. */
  renderImage?: (props: MessagePartsImageProps) => ReactNode;
  /**
   * A hook: editing a selected area of the stored picture `fileId`, or `null` where that cannot be
   * offered, such as a shared chat. `sentId` names the message whose answer the caller waits for.
   * Without it an image window offers no area editing.
   */
  useImageArea?: (fileId: string, sentId: string | null) => ImageArea | null;
  /** Renders the app's preview dialog for an attached file. */
  renderFilePreview: (props: MessagePartsFilePreviewProps) => ReactNode;
  /** Whether streamed text fades in word by word: the viewer's setting, unless motion is reduced. */
  useSmoothStreaming: () => boolean;
  /** An agent the viewer can see, by id. */
  useAgent: (agentId: string) => AgentDisplay | undefined;
  /**
   * Draws a message's content parts, for a host that adds to the package's `ContentParts`; build
   * it with `contentPartsRenderer(slots)`. Without it the package's renderer draws them with no
   * slots.
   */
  renderContentParts?: ContentPartsRenderer;
  /** Renders an agent's avatar; `undefined` when the agent is unknown. */
  renderAgentIcon: (agent: AgentDisplay | undefined) => ReactNode;
  /** Renders an agent's bare inline avatar, without the message icon around it. */
  renderAgentAvatar: (agent: AgentDisplay | undefined) => ReactNode;
  /** The viewer's font size utility, applied to reasoning and summary text. */
  useFontSize: () => string;
  /** Whether the viewer wants reasoning expanded by default. */
  useShowThinking: () => boolean;
  /** Whether the viewer wants tool cards and tool groups expanded by default. */
  useAutoExpandTools: () => boolean;
  /** Whether the viewer wants LaTeX in markdown rendered as math. */
  useLaTeXParsing: () => boolean;
  /** The direction chat text is typed in; `auto` resolves it from the text itself. */
  useChatDirection: () => 'auto' | 'ltr' | 'rtl';
  /** How the viewer prefers user-authored text to display. */
  useUserTextPreferences: () => MessagePartsUserTextPreferences;
  /** The signed-in user. */
  useUser: () => MessagePartsUser;
  /** The user's uploaded files keyed by file id, used to hydrate attachment metadata. */
  useFileMap: () => Record<string, TFile> | undefined;
  /** The notification function. */
  useToast: () => MessagePartsToast;
  /** Whether the sandbox for a code tool call is still starting. */
  useSandboxStarting: (toolCallId: string) => boolean;
  /** Live inner-call trace of one programmatic tool call in one message. */
  usePtcTrace: (messageId: string, toolCallId: string) => PtcTrace;
  /**
   * Which mounted card owns the row for a tool artifact, so one file renders once across tool
   * calls and messages. The key is the artifact id.
   */
  useToolArtifactClaim: (
    artifactId: string,
  ) => [string | null, Dispatch<SetStateAction<string | null>>];
  /**
   * A hook: the panel that shows artifacts of the library, or `null` where none can be opened,
   * such as a page that only prints a chat. Its functions are stable across renders. Without it
   * a published artifact is named in the reply and cannot be opened.
   */
  useExhibitPanel?: () => ExhibitPanel | null;
  /** Whether a steer in a conversation is being escalated to an interrupt. */
  useSteerEscalating: (conversationId: string) => boolean;
  /** The conversation a pane is showing, or `null`. */
  usePaneConversationId: (index: number) => string | null;
  /**
   * Whether a steer was just applied live (and should animate in), plus a stable function that
   * clears that mark for a steer id once the part has seen it.
   */
  useLiveAppliedSteer: (steerId: string) => [boolean, (steerId: string) => void];
  /** Whether the calling message renders under a public share link, and which. */
  useShare: () => MessagePartsShare;
  /**
   * The skill a call loaded, by the id the server stamped on the call, when the reader can open
   * that skill; an id the reader cannot open, or no longer exists, resolves to `undefined`. An
   * empty id, or `enabled` false, skips the lookup.
   */
  useLoadedSkill: (id: string, enabled: boolean) => LoadedSkill | undefined;
  /**
   * A hook: how a reader undoes an automatic skill edit and reaches the skill's history. Without
   * it a stamped edit is labeled and offers no Undo.
   */
  useSkillUndo?: () => SkillUndo | undefined;
  /** Localization, MCP lookups, OAuth binding and the app's renderers for a generic tool call. */
  useToolCallChrome: () => ToolCallChrome;
  /**
   * Draws a fenced code block, for a host that adds to the package's `CodeBlock`: a run button,
   * the output of its runs. Without it a fence is the package's block, which copies and downloads
   * and runs nothing.
   */
  renderCodeBlock?: (props: MarkdownCodeBlockProps) => ReactNode;
  /** Draws a `mermaid` fence. Without it the fence is an ordinary code block. */
  renderMermaid?: (props: MarkdownMermaidProps) => ReactNode;
  /**
   * Draws a visual that the model wrote as a page of its own, once its reply is finished. The title
   * is already above it. Without this, people read its sentence.
   */
  renderVisual?: (props: MessagePartsVisualProps) => ReactNode;
  /**
   * A hook a markdown link calls once per render with the id of the file it points at, or `''`
   * for any other link. The function it returns resolves to a URL the browser can save, or to
   * nothing when the file could not be fetched. Without it a file link is an ordinary link.
   */
  useFileDownload?: (fileId: string) => () => Promise<string | undefined>;
  /**
   * Draws a link to a file the run produced, which downloads it the way the host stores it. Without
   * it the link is an ordinary anchor to the file's path.
   */
  renderFileLink?: (props: MessagePartsFileLinkProps) => ReactNode;
  /**
   * A hook that loads the stored content of one tool call, for a call the server sent as a
   * preview: its arguments or output shortened, or a subagent's activity left out. It runs once
   * the reader opens the card. Without it a previewed call says its content could not be loaded.
   */
  useToolCallPart?: ToolContentQuery;
  /**
   * A hook that returns how a paused tool call or question in the calling message resumes the run:
   * the conversation's fields and the requests that send a decision or an answer. Called by the
   * approval controls and the question card. Without it, or when it returns `null`, they use an
   * `ApprovalResumeHostProvider` above them; with neither, they render disabled and say the request
   * cannot be answered from here.
   */
  useApprovalResumeHost?: () => ApprovalResumeHost | null;
  /**
   * Asks whether the chat follows something, or has a schedule made, and with which tools, in
   * place of the plain approval buttons. The tools on offer are the host's to read. Without it a yes changes no tool access.
   */
  renderFollowChoice?: (props: FollowChoiceProps) => ReactNode;
  /**
   * A hook that shares a paused question with the host's composer, for a host whose composer can
   * take the question over. Called with the conversation of the calling message. Without it the
   * question is answered in its card only.
   */
  useAskAnswerMode?: (conversationId: string | null | undefined) => AskCardMode;
  /**
   * The host's additions to a reply's markdown, or nothing. Called while rendering, so it must
   * return the same object until the additions change. The lighter renderer for cards and the
   * error boundary's fallback do not use them.
   */
  markdownExtensions?: () => MarkdownExtensions | null | undefined;
  /**
   * Told when an error boundary of the package's caught a render that threw, with the boundary's
   * name (`'markdown'`). For a host's error reporting; the boundary has already drawn its fallback.
   */
  onBoundaryError?: (boundary: string, error: Error) => void;
  /**
   * A hook an error card calls with the row that failed, returning what the host knows beyond it:
   * the conversation the chat shows, the agents a transcript can name, the endpoint configuration
   * and whether compaction is offered. It must return the same object until one of those changes.
   * Without it an error names what its row says and nothing more: key ownership stays unknown, so
   * the copy is the generic sentence and no key can be updated from the card.
   */
  useErrorEnvironment?: (source?: ErrorSource) => ErrorEnvironment;
  /** A hook: whether the reader may open the agent builder. Without it an agent error never
   *  claims the reader can edit the agent, and names its owner or an administrator instead. */
  useAgentBuilderAccess?: () => AgentBuilderAccess;
  /** A hook: how the deployment shows balances. Without it a balance error shows credits. */
  useBalanceDisplay?: () => MessagePartsBalanceDisplay;
  /**
   * Draws the host's dialog for the reader's own key of an endpoint, opened from a key error.
   * Without it a key error explains itself and offers no button.
   */
  renderSetKeyDialog?: (props: SetKeyDialogProps) => ReactNode;
  /**
   * Draws what a reader can do about a failure beyond reading it, such as sending the turn again
   * without its files, inside the error's box under its text. Without it the error stands alone.
   */
  renderErrorActions?: (props: ErrorActionsProps) => ReactNode;
}

const noop = (): void => undefined;
const unbound = (): Promise<unknown> => Promise.resolve(undefined);
const noToast: MessagePartsToast = noop;
const noClaim: [string | null, Dispatch<SetStateAction<string | null>>] = [null, noop];
const noShare: MessagePartsShare = {};
const noServers: readonly string[] = [];
/** A page with no user has no name to put on a turn, so a user turn keeps the package's label. */
const userText: MessagePartsUserTextPreferences = {
  enableUserMsgMarkdown: true,
  collapseLongUserMessages: true,
  usernameDisplay: false,
};

function useFallbackMessage(): MessagePartMessage {
  const { messageId, isSubmitting, isLatestMessage, nextType, conversationId, partIndex } =
    useMessageContext();
  return { messageId, isSubmitting, isLatestMessage, nextType, conversationId, partIndex };
}

function useFallbackLiveAppliedSteer(steerId: string): [boolean, (steerId: string) => void] {
  const applied = useAtomValue(liveAppliedSteerFamily(steerId));
  const setIds = useSetAtom(liveAppliedSteerIdsAtom);
  const consume = useCallback(
    (id: string) =>
      setIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : prev)),
    [setIds],
  );
  return [applied, consume];
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
const canMatchMedia = (): boolean =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function';
const readReducedMotion = (): boolean =>
  canMatchMedia() && window.matchMedia(REDUCED_MOTION).matches;
const readFullMotion = (): boolean => false;

function watchReducedMotion(notify: () => void): () => void {
  if (!canMatchMedia()) {
    return noop;
  }
  const media = window.matchMedia(REDUCED_MOTION);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}

/** LibreChat's default: streamed text fades in, unless the reader asked for reduced motion. */
function useFallbackSmoothStreaming(): boolean {
  return !useSyncExternalStore(watchReducedMotion, readReducedMotion, readFullMotion);
}

const openUrl: ToolCallChrome['openUrl'] = (url) => {
  window.open(url, '_blank', 'noopener,noreferrer');
};
const logError: ToolCallChrome['logError'] = (message, error) => {
  console.error(message, error);
};

/** A card's strings from the shipped translations, with no MCP catalog and no sign-in to bind. */
function useFallbackToolCallChrome(): ToolCallChrome {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      localize: (key, values) => t(key, values),
      mcpServerNames: noServers,
      mcpIconUrl: () => undefined,
      bindMCPOAuth: unbound,
      bindActionOAuth: unbound,
      openUrl,
      logError,
    }),
    [t],
  );
}

/**
 * The host parts read with no provider and no registered default: LibreChat's default settings,
 * the package's own stores for what its streams write (the message a part is in, the trace of a
 * programmatic call, a starting sandbox, a steer), and nothing for what only an app has (a user,
 * files, agents, a skill library, a share link, somewhere to show a toast). Each optional slot it
 * leaves out draws the package's own element.
 *
 * It names no component and nothing from `@librechat/client`: this module is in every graph that
 * touches a part, so what it loads, every such graph loads.
 */
const fallbackHost: MessagePartsHost = {
  useMessage: useFallbackMessage,
  renderFilePreview: () => null,
  useSmoothStreaming: useFallbackSmoothStreaming,
  useAgent: () => undefined,
  renderAgentIcon: () => null,
  renderAgentAvatar: () => null,
  useFontSize: () => 'text-base',
  useShowThinking: () => false,
  useAutoExpandTools: () => false,
  useLaTeXParsing: () => true,
  useChatDirection: () => 'auto',
  useUserTextPreferences: () => userText,
  useUser: () => undefined,
  useFileMap: () => undefined,
  useToast: () => noToast,
  useSandboxStarting: (toolCallId) => useAtomValue(sandboxStartingByToolCallId(toolCallId)),
  usePtcTrace: (messageId, toolCallId) =>
    useAtomValue(
      ptcTraceByToolCallId(toolCallId && messageId ? ptcTraceKey(messageId, toolCallId) : ''),
    ),
  useToolArtifactClaim: () => noClaim,
  useSteerEscalating: (conversationId) => useAtomValue(escalatingSteerFamily(conversationId)),
  usePaneConversationId: () => null,
  useLiveAppliedSteer: useFallbackLiveAppliedSteer,
  useShare: () => noShare,
  useLoadedSkill: () => undefined,
  useToolCallChrome: useFallbackToolCallChrome,
};

/**
 * A host from the members an app has something for; every other member is the package's own, as
 * `useMessagePartsHost` returns it with no host at all. Build it once, outside render: a host stays
 * the same object for the life of the tree it wraps.
 */
export function createMessagePartsHost(
  overrides: Partial<MessagePartsHost> = {},
): MessagePartsHost {
  const supplied = Object.entries(overrides).filter(([, member]) => member !== undefined);
  return { ...fallbackHost, ...Object.fromEntries(supplied) };
}

const MessagePartsHostContext = createContext<MessagePartsHost | null>(null);

let defaultHost: MessagePartsHost = fallbackHost;

/**
 * Registers the host that parts rendered outside any `MessagePartsHostProvider` read, the way
 * `react-i18next` registers its instance. An app registers its own once, when the module that
 * builds it loads; a provider always wins over it.
 */
export function setDefaultMessagePartsHost(host: MessagePartsHost): void {
  defaultHost = host;
}

/** Supplies the host the message parts read from. */
export function MessagePartsHostProvider({
  host,
  children,
}: {
  host: MessagePartsHost;
  children: ReactNode;
}): ReactNode {
  return (
    <MessagePartsHostContext.Provider value={host}>{children}</MessagePartsHostContext.Provider>
  );
}

/** The host of the nearest provider, else the registered default, else the package's own. */
export function useMessagePartsHost(): MessagePartsHost {
  return useContext(MessagePartsHostContext) ?? defaultHost;
}
