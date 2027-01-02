import type {
  TArtifactVersionListParams,
  TArtifactVersionRef,
  TArtifactListParams,
} from './types/exhibits';
import type { StartupConfigContext } from './config';
import type { DeadLetterParams } from './types/dead';
import type * as l from './marketplaceRead';
import type * as t from './types';
import { ResourceType } from './accessPermissions';
import * as q from './types/queries';

let BASE_URL = '';
if (
  typeof process === 'undefined' ||
  (process as typeof process & { browser?: boolean }).browser === true
) {
  // process is only available in node context, or process.browser is true in client-side code
  // This is to ensure that the BASE_URL is set correctly based on the <base>
  // element in the HTML document, if it exists.
  const baseEl = document.querySelector('base');
  BASE_URL = baseEl?.getAttribute('href') || '/';
}

if (BASE_URL && BASE_URL.endsWith('/')) {
  BASE_URL = BASE_URL.slice(0, -1);
}

export const apiBaseUrl = () => BASE_URL;

const DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;

/**
 * Encodes one dynamic URL path segment and refuses dot-only segments.
 *
 * `encodeURIComponent` leaves `.` and `..` unchanged, and URL resolution removes
 * both raw and percent-encoded dot segments (`%2e`, `%2e%2e`), which would direct
 * the request to another path.
 */
export function encodePathSegment(value: string): string {
  const segment = String(value);
  if (segment === '.' || segment === '..') {
    throw new Error(`Invalid path segment: "${segment}"`);
  }
  return encodeURIComponent(segment);
}

/** Page paths owned by the router. Only the connections page lives under `/settings`. */
const APP_PAGE_PATHS = [
  'a',
  'agents',
  'automations',
  'background-sign-in',
  'c',
  'channels',
  'code',
  'd',
  'events',
  'forgot-password',
  'insights',
  'login',
  'oauth',
  'projects',
  'prompts',
  'register',
  'reset-password',
  'responses',
  'search',
  'settings/connections',
  'share',
  'skills',
  'verify',
  'workspace',
];

const APP_PAGE_PATH_PATTERN = new RegExp(`^/(?:${APP_PAGE_PATHS.join('|')})(?:[/?#]|$)`, 'i');

/** Whether a root-relative path is one of the client router's pages (`/c/new`, `/login`, ...). */
export function isAppPagePath(path: string): boolean {
  return APP_PAGE_PATH_PATTERN.test(path);
}

const APP_SERVED_ROOT_PATTERN =
  /^\/(?:api|images|assets|fonts|oauth|health|livez|metrics)(?:[/?#]|$)/i;

const isAppOwnedPath = (path: string): boolean =>
  APP_SERVED_ROOT_PATTERN.test(path) || APP_PAGE_PATH_PATTERN.test(path);

/**
 * Makes a URL the app serves itself loadable under a subdirectory deployment.
 *
 * `<base href>` only applies to relative URLs; a root-relative one such as a stored
 * `/images/<user>/<file>` path, `/api/...` or `/c/<id>` is requested against the origin
 * root and 404s when the app lives at `/<base>`. Those get the base prefix. Absolute,
 * protocol-relative, `data:`/`blob:`, relative and already-prefixed URLs are returned
 * unchanged. Callers must know that any root-relative path belongs to LibreChat.
 */
export function resolveAppUrl<T extends string | null | undefined>(
  url: T,
  baseUrl?: string,
): T extends string ? string : T;
export function resolveAppUrl(
  url: string | null | undefined,
  baseUrl = BASE_URL,
): string | null | undefined {
  if (!baseUrl || !url || url[0] !== '/' || url[1] === '/' || url[1] === '\\') {
    return url;
  }
  let origin = '';
  let prefix = baseUrl.replace(/\/+$/, '');
  if (/^https?:\/\//i.test(baseUrl)) {
    try {
      const parsed = new URL(baseUrl);
      origin = parsed.origin;
      prefix = parsed.pathname.replace(/\/+$/, '');
    } catch {
      return url;
    }
  }
  if (!prefix) {
    return origin ? `${origin}${url}` : url;
  }
  const rest = url.slice(prefix.length);
  if (url.startsWith(prefix) && (rest === '' || '/?#'.includes(rest[0]))) {
    const servedCollision = APP_SERVED_ROOT_PATTERN.test(prefix);
    const pageCollision = !servedCollision && APP_PAGE_PATH_PATTERN.test(prefix);
    const alreadyPrefixed =
      (!servedCollision && !pageCollision) ||
      (servedCollision
        ? rest === '' ||
          rest === '/' ||
          rest[0] === '?' ||
          rest[0] === '#' ||
          APP_SERVED_ROOT_PATTERN.test(rest)
        : isAppOwnedPath(rest));
    if (alreadyPrefixed) {
      return origin ? `${origin}${url}` : url;
    }
  }
  return `${origin}${prefix}${url}`;
}
const handoff = () => `${BASE_URL}/api/agents/session-handoff`;
export const handoffProposals = () => `${handoff()}/proposals`;
export const handoffConfirmations = () => `${handoff()}/confirmations`;
export const handoffReceipt = (id: string) => `${handoff()}/receipts/${encodePathSegment(id)}`;
export const responseReview = (responseId: string): string =>
  `${BASE_URL}/api/agents/responses/${encodePathSegment(responseId)}/review`;
export const responseCancel = (responseId: string): string =>
  `${BASE_URL}/api/agents/responses/${encodePathSegment(responseId)}/cancel`;

export const discordApplications = (): string => `${apiBaseUrl()}/api/channels/discord/apps`;
export const discordCommands = (applicationId: string): string =>
  `${discordApplications()}/${encodePathSegment(applicationId)}/commands`;
export const discordGuilds = (installationId?: string): string =>
  `${apiBaseUrl()}/api/channels/discord/guilds${installationId ? `/${encodePathSegment(installationId)}` : ''}`;

export const discordAgentBindings = (agentId: string): string =>
  `${apiBaseUrl()}/api/channels/discord/agents/${encodePathSegment(agentId)}/bindings`;
export const discordBinding = (agentId: string): string =>
  `${apiBaseUrl()}/api/channels/discord/agents/${encodePathSegment(agentId)}/binding`;

export const discordConnect = (): string => `${apiBaseUrl()}/api/channels/discord/connect`;
export const discordAttempt = (flowId: string): string =>
  `${apiBaseUrl()}/api/channels/discord/attempts/${encodePathSegment(flowId)}`;

export const channelLinksSummary = (): string => `${apiBaseUrl()}/api/channels/links/summary`;
export const channelProviderLinks = (provider: string, linkId?: string): string =>
  `${apiBaseUrl()}/api/channels/links/${encodePathSegment(provider)}${linkId ? `/${encodePathSegment(linkId)}` : ''}`;

export const slackWorkspaces = (workspaceId?: string): string =>
  `${apiBaseUrl()}/api/channels/workspaces${workspaceId ? `/${encodePathSegment(workspaceId)}` : ''}`;

export const agentChannels = (agentId: string, channelId?: string): string =>
  `${BASE_URL}/api/agents/${encodePathSegment(agentId)}/channels${
    channelId ? `/${encodePathSegment(channelId)}` : ''
  }`;

// Testing this buildQuery function
const buildQuery = (params: Record<string, unknown>): string => {
  const query = Object.entries(params)
    .filter(([, value]) => {
      if (Array.isArray(value)) {
        return value.length > 0;
      }
      return value !== undefined && value !== null && value !== '';
    })
    .map(([key, value]) => {
      if (Array.isArray(value)) {
        return value.map((v) => `${key}=${encodeURIComponent(String(v))}`).join('&');
      }
      return `${key}=${encodeURIComponent(String(value))}`;
    })
    .join('&');
  return query ? `?${query}` : '';
};

export const health = () => `${BASE_URL}/health`;
export const user = () => `${BASE_URL}/api/user`;
export const userName = () => `${user()}/name`;
export const userPreferences = () => `${user()}/preferences`;

export const balance = () => `${BASE_URL}/api/balance`;

export const userPlugins = () => `${BASE_URL}/api/user/plugins`;

export const deleteUser = () => `${BASE_URL}/api/user/delete`;
export const codeEnvironments = () => `${BASE_URL}/api/code-environments`;
export const codeSetupAttempt = (attemptId: string) =>
  `${codeEnvironments()}/setup/${encodePathSegment(attemptId)}`;
export const codeSetupApprove = (attemptId: string) => `${codeSetupAttempt(attemptId)}/approve`;
export const codeSetupDeny = (attemptId: string) => `${codeSetupAttempt(attemptId)}/deny`;
export const codeEnvironmentPairings = () => `${codeEnvironments()}/pairings`;
export const codeEnvironmentById = (id: string) => `${codeEnvironments()}/${encodePathSegment(id)}`;
export const codeEnvironmentSettings = (id: string) => `${codeEnvironmentById(id)}/settings`;
export const codeEnvironmentStatus = (id: string) => `${codeEnvironmentById(id)}/status`;
export const codeEnvironmentConversationDecision = (conversationId: string) =>
  `${codeEnvironments()}/conversations/${encodePathSegment(conversationId)}/decision`;

const messagesRoot = `${BASE_URL}/api/messages`;

export const messages = (params: q.MessagesListParams) => {
  const { conversationId, messageId, ...rest } = params;

  if (conversationId && messageId) {
    return `${messagesRoot}/${encodePathSegment(conversationId)}/${encodePathSegment(messageId)}`;
  }

  if (conversationId) {
    return `${messagesRoot}/${encodePathSegment(conversationId)}`;
  }

  return `${messagesRoot}${buildQuery(rest)}`;
};

export const messagesArtifacts = (messageId: string) =>
  `${messagesRoot}/artifact/${encodePathSegment(messageId)}`;

/** The child calls of a stored message's subagent transcripts that the given files belong to. */
export const messageSubagentAttachmentCalls = ({
  conversationId,
  messageId,
  files,
}: q.SubagentAttachmentCallsParams) =>
  `${messagesRoot}/${encodePathSegment(conversationId)}/${encodePathSegment(messageId)}/subagent-calls?files=${encodeURIComponent(JSON.stringify(files))}`;

/** One tool-call part of a stored message, in full. */
/** The identity a stored tool-call part is read by, as a query string appended to `path`. */
const withToolCallIdentity = (
  path: string,
  { toolCallId, stepId, agentId }: Pick<q.ToolCallPartParams, 'toolCallId' | 'stepId' | 'agentId'>,
) => {
  const query = [
    ['toolCallId', toolCallId],
    ['stepId', stepId],
    ['agentId', agentId],
  ]
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');
  return query === '' ? path : `${path}?${query}`;
};

export const messageToolCallPart = (params: q.ToolCallPartParams, baseUrl = BASE_URL) =>
  withToolCallIdentity(
    `${baseUrl}/api/messages/${encodePathSegment(params.conversationId)}/${encodePathSegment(params.messageId)}/parts/${encodePathSegment(String(params.partIndex))}`,
    params,
  );

export const playground = (conversationId: string) =>
  `${messagesRoot}/playground/${encodePathSegment(conversationId)}`;

export const messagesBranch = () => `${messagesRoot}/branch`;

const shareRoot = `${BASE_URL}/api/share`;
export const shareMessages = (shareId: string) => `${shareRoot}/${encodePathSegment(shareId)}`;
export const forkSharedMessages = (shareId: string) => `${shareMessages(shareId)}/fork`;
export const sharedStartupConfig = (shareId: string) => `${shareMessages(shareId)}/config`;
export const getSharedLink = (conversationId: string) =>
  `${shareRoot}/link/${encodePathSegment(conversationId)}`;
export const getSharedLinks = (
  pageSize: number,
  sortBy: 'title' | 'createdAt',
  sortDirection: 'asc' | 'desc',
  search?: string,
  cursor?: string,
) => `${shareRoot}${buildQuery({ pageSize, sortBy, sortDirection, search, cursor })}`;
export const createSharedLink = (conversationId: string) =>
  `${shareRoot}/${encodePathSegment(conversationId)}`;
export const updateSharedLink = (shareId: string) => `${shareRoot}/${encodePathSegment(shareId)}`;
/** Artifacts of a chat: how many its owner may share with it, and one of a shared chat. */
export const chatArtifacts = (conversationId: string, targetMessageId?: string) =>
  `${getSharedLink(conversationId)}/artifacts${buildQuery({ targetMessageId })}`;
export const sharedArtifact = (shareId: string, artifactId: string, version: number) =>
  `${shareMessages(shareId)}/artifacts/${encodePathSegment(artifactId)}/versions/${encodePathSegment(String(version))}`;
/** What a page shows in one of its places, for a person, a visitor or a reader of a chat. */
export const sharedArtifactEmbeds = (shareId: string) =>
  `${shareMessages(shareId)}/artifacts/embeds`;
/** What an open artifact of a shared chat asks about what it shows. */
export const sharedArtifactCheck = (shareId: string, artifactId: string, version: number) =>
  `${sharedArtifact(shareId, artifactId, version)}/check`;
/** Files of a shared chat, opened by what opens the chat: its link, or the project it is shared
 *  with, where `shareId` is the id of the shared chat. */
export const sharedFile = (shareId: string, fileId: string, projectId?: string) =>
  `${projectId ? projectChat(projectId, shareId) : shareMessages(shareId)}/files/${encodePathSegment(fileId)}`;
export const sharedFileDownload = (shareId: string, fileId: string, projectId?: string) =>
  `${sharedFile(shareId, fileId, projectId)}/download`;
export const sharedFilePreview = (shareId: string, fileId: string, projectId?: string) =>
  `${sharedFile(shareId, fileId, projectId)}/preview`;

const keysEndpoint = `${BASE_URL}/api/keys`;

export const keys = () => keysEndpoint;

export const userKeyQuery = (name: string) => `${keysEndpoint}?name=${encodeURIComponent(name)}`;

export const revokeUserKey = (name: string) => `${keysEndpoint}/${encodePathSegment(name)}`;

export const revokeAllUserKeys = () => `${keysEndpoint}?all=true`;

const apiKeysEndpoint = `${BASE_URL}/api/api-keys`;

export const apiKeys = () => apiKeysEndpoint;

export const apiKeyById = (id: string) => `${apiKeysEndpoint}/${encodePathSegment(id)}`;

/** The agents an API key can be granted for. */
export const apiKeyAgents = () => `${apiKeysEndpoint}/agents`;

/** The MCP grant an API key holds for one agent. */
export const apiKeyMCPConsent = (id: string, agentId: string) =>
  `${apiKeyById(id)}/agents/${encodePathSegment(agentId)}/mcp-consent`;

export const conversationsRoot = `${BASE_URL}/api/convos`;

export const conversations = (params: q.ConversationListParams) => {
  return `${conversationsRoot}${buildQuery(params)}`;
};

export const conversationById = (id: string) => `${conversationsRoot}/${encodePathSegment(id)}`;

/** The conversation, answered 204 rather than 404 when there is nothing to show yet. */
export const conversationIfFound = (id: string) => `${conversationById(id)}?missing=empty`;

export const parentSubagents = (parentConversationId: string) =>
  `${conversationById(parentConversationId)}/subagents`;

export const subagentThread = (
  parentConversationId: string,
  threadId: string,
  taskId?: string,
  cursor?: string,
) => {
  const endpoint = `${parentSubagents(parentConversationId)}/${encodePathSegment(threadId)}`;
  if (taskId != null) return `${endpoint}?taskId=${encodeURIComponent(taskId)}`;
  return cursor == null ? endpoint : `${endpoint}?cursor=${encodeURIComponent(cursor)}`;
};

/** A child thread's messages, read through the parent conversation that owns it. */
export const subagentThreadMessages = (parentConversationId: string, threadId: string) =>
  `${parentSubagents(parentConversationId)}/${encodePathSegment(threadId)}/messages`;

/** One page of a child thread's messages: the newest, or the one before `cursor`. */
export const subagentThreadMessagesPage = (
  parentConversationId: string,
  threadId: string,
  page: { limit: number; cursor?: string },
) => {
  const query = new URLSearchParams({ limit: String(page.limit) });
  if (page.cursor != null) {
    query.set('cursor', page.cursor);
  }
  return `${subagentThreadMessages(parentConversationId, threadId)}?${query.toString()}`;
};

/** One full tool-call part of a child thread's message; `conversationId` is the thread. */
export const subagentThreadToolCallPart = (
  parentConversationId: string,
  params: q.ToolCallPartParams,
) =>
  withToolCallIdentity(
    `${subagentThreadMessages(parentConversationId, params.conversationId)}/${encodePathSegment(params.messageId)}/parts/${encodePathSegment(String(params.partIndex))}`,
    params,
  );

export const subagentTaskContent = (
  parentConversationId: string,
  threadId: string,
  taskId: string,
  afterSequence?: number,
  cursor?: string,
) => {
  const endpoint = `${parentSubagents(parentConversationId)}/${encodePathSegment(threadId)}/tasks/${encodePathSegment(taskId)}/content`;
  if (cursor != null) return `${endpoint}?cursor=${encodeURIComponent(cursor)}`;
  return afterSequence == null
    ? endpoint
    : `${endpoint}?afterSequence=${encodeURIComponent(String(afterSequence))}`;
};

export const subagentControl = (parentConversationId: string, threadId: string) =>
  `${parentSubagents(parentConversationId)}/${encodePathSegment(threadId)}/control`;

export const subagentControlReceipt = (
  parentConversationId: string,
  threadId: string,
  taskId: string,
  invocationId: string,
) =>
  `${parentSubagents(parentConversationId)}/${encodePathSegment(threadId)}/tasks/${encodePathSegment(taskId)}/controls/${encodePathSegment(invocationId)}`;

export const backgroundTasks = (conversationId: string) =>
  `${conversationById(conversationId)}/background-tasks`;

export const backgroundTasksCancel = (conversationId: string) =>
  `${backgroundTasks(conversationId)}/cancel`;

export const fileExclusion = (conversationId: string) =>
  `${conversationById(conversationId)}/files/exclusion`;

export const codeApprovalMode = (conversationId: string) =>
  `${conversationById(conversationId)}/code-approval-mode`;

export const conversationPullRequest = (conversationId: string) =>
  `${conversationById(conversationId)}/pull-request`;

export const conversationPullRequests = () => `${conversationsRoot}/pull-requests`;

const pullRequestOAuthRoot = `${BASE_URL}/api/pull-requests/oauth`;

export const pullRequestConnection = () => `${pullRequestOAuthRoot}/status`;

export const pullRequestConnect = () => `${pullRequestOAuthRoot}/connect`;

export const pullRequestDisconnect = () => pullRequestOAuthRoot;

export const backgroundSignIn = () => `${BASE_URL}/api/background-sign-in`;

const integrationsRoot = `${BASE_URL}/api/integrations`;

export const integrations = () => integrationsRoot;

/** Starts a sign-in for `features`; `account` re-consents an account already connected. */
export const integrationConnect = (
  provider: string,
  params: { features: readonly string[]; account?: string; privateRepos?: boolean },
) => {
  const query = new URLSearchParams({ features: params.features.join(',') });
  if (params.privateRepos) query.set('private', 'true');
  if (params.account != null) query.set('account', params.account);
  return `${integrationsRoot}/${encodePathSegment(provider)}/connect?${query.toString()}`;
};

export const integrationAccount = (id: string) =>
  `${integrationsRoot}/accounts/${encodePathSegment(id)}`;

export const integrationDefault = (id: string) => `${integrationAccount(id)}/default`;

export const integrationNotice = (id?: string) =>
  id ? `${integrationsRoot}/notice?id=${encodeURIComponent(id)}` : `${integrationsRoot}/notice`;

export const integrationMismatch = (flow: string) =>
  `${integrationsRoot}/oauth/mismatch?flow=${encodeURIComponent(flow)}`;

export const genTitle = (conversationId: string) =>
  `${conversationsRoot}/gen_title/${encodePathSegment(conversationId)}`;

export const updateConversation = () => `${conversationsRoot}/update`;

export const archiveConversation = () => `${conversationsRoot}/archive`;
export const archiveAllConversations = () => `${conversationsRoot}/archive/all`;
export const pinConversation = () => `${conversationsRoot}/pin`;
export const markConversationSeen = () => `${conversationsRoot}/seen`;
export const markConversationUnread = () => `${conversationsRoot}/unread`;

export const deleteConversation = () => `${conversationsRoot}`;

export const deleteAllConversation = () => `${conversationsRoot}/all`;

export const importConversation = () => `${conversationsRoot}/import`;
export const conversationImportJobs = () => `${importConversation()}/jobs`;
export const conversationImportJob = (id: string) =>
  `${conversationImportJobs()}/${encodePathSegment(id)}`;

export const forkConversation = () => `${conversationsRoot}/fork`;

export const duplicateConversation = () => `${conversationsRoot}/duplicate`;

export const listingsRoot = `${BASE_URL}/api/marketplace/listings`;

export const listings = (params: l.TListingListParams = {}) => {
  const { shared, mine, ...rest } = params;
  return `${listingsRoot}${buildQuery({
    ...rest,
    shared: shared ? 'true' : undefined,
    mine: mine ? 'true' : undefined,
  })}`;
};

export const listingBySlug = (slug: string) => `${listingsRoot}/${encodePathSegment(slug)}`;

export const listingVersions = (id: string) => `${listingsRoot}/${encodePathSegment(id)}/versions`;

export const promotedListings = () => `${BASE_URL}/api/marketplace/promoted`;

const listingAction = (id: string, action: string) =>
  `${listingsRoot}/${encodePathSegment(id)}/${action}`;
export const reviewQueue = (cursor?: string) =>
  `${BASE_URL}/api/marketplace/review${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
export const reviewVersion = (versionId: string, decision: 'approve' | 'reject') =>
  `${BASE_URL}/api/marketplace/versions/${encodePathSegment(versionId)}/${encodePathSegment(decision)}`;
export const reviewVersionDetail = (versionId: string) =>
  `${BASE_URL}/api/marketplace/versions/${encodePathSegment(versionId)}`;
export const reviewVersionFile = (versionId: string, path: string) =>
  `${reviewVersionDetail(versionId)}/file?path=${encodeURIComponent(path)}`;
export const reportedListings = (cursor?: string) =>
  `${BASE_URL}/api/marketplace/reported${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
export const listingReports = (id: string, cursor?: string) =>
  `${listingAction(id, 'reports')}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
export const dismissListingReports = (id: string) => listingAction(id, 'reports/dismiss');
export const restoreListing = (id: string) => listingAction(id, 'restore');
export const listingReviews = (id: string) => listingAction(id, 'reviews');
export const unlistListing = (id: string) => listingAction(id, 'unlist');
export const relistListing = (id: string) => listingAction(id, 'relist');
export const promoteListing = (id: string) => listingAction(id, 'promote');
export const demoteListing = (id: string) => listingAction(id, 'demote');
export const reportListing = (id: string) => listingAction(id, 'report');
export const takedownListing = (id: string) => listingAction(id, 'takedown');
export const incompleteListingJobs = (cursor?: string) =>
  `${BASE_URL}/api/marketplace/jobs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
export const listingJobs = (id: string) => listingAction(id, 'jobs');
export const retryListingJob = (id: string) => listingAction(id, 'jobs/retry');
export const listingInstall = (id: string) => listingAction(id, 'install');
export const updateListingInstall = (id: string) => listingAction(id, 'install/update');

export const projectsRoot = `${BASE_URL}/api/projects`;

export const projects = (params: q.ProjectListParams = {}) => {
  return `${projectsRoot}${buildQuery(params)}`;
};

export const projectById = (id: string) => `${projectsRoot}/${encodePathSegment(id)}`;

export const sharedProjectCount = (): string => `${projectsRoot}/owned/shared`;

/** Who owns it: a POST names the member who takes it over. */
export const projectOwner = (projectId: string) => `${projectById(projectId)}/owner`;

export const projectFiles = (projectId: string) => `${projectById(projectId)}/files`;
export const projectAvailableFiles = (
  projectId: string,
  params: q.ProjectAvailableFilesParams = {},
) => `${projectById(projectId)}/files/available${buildQuery(params)}`;

export const projectFile = (projectId: string, fileId: string) =>
  `${projectFiles(projectId)}/${encodePathSegment(fileId)}`;

export const projectConversation = (conversationId: string) =>
  `${projectsRoot}/conversations/${encodePathSegment(conversationId)}`;

/** How a chat of one's own is shared with its project, and what sharing it would include. */
export const projectChatStatus = (conversationId: string, targetMessageId?: string) =>
  `${projectConversation(conversationId)}/share${buildQuery({ targetMessageId })}`;
/** The chats members share with a project, read only. */
export const projectChats = (projectId: string, cursor?: string) =>
  `${projectById(projectId)}/chats${buildQuery({ cursor })}`;
export const projectChat = (projectId: string, chatId: string) =>
  `${projectChats(projectId)}/${encodePathSegment(chatId)}`;
export const continueProjectChat = (projectId: string, chatId: string) =>
  `${projectChat(projectId, chatId)}/continue`;

export const search = (q: string, cursor?: string | null) =>
  `${BASE_URL}/api/search?q=${encodeURIComponent(q)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;

export const searchEnabled = () => `${BASE_URL}/api/search/enable`;

export const presets = () => `${BASE_URL}/api/presets`;

export const deletePreset = () => `${BASE_URL}/api/presets/delete`;

export const aiEndpoints = () => `${BASE_URL}/api/endpoints`;

export const tokenConfig = (endpoint?: string) =>
  `${BASE_URL}/api/endpoints/token-config${endpoint == null ? '' : `?endpoint=${encodeURIComponent(endpoint)}`}`;

export const reasoningCapabilities = (endpoint: string) =>
  `${BASE_URL}/api/endpoints/reasoning-capabilities?endpoint=${encodeURIComponent(endpoint)}`;

export const models = (endpoint?: string) =>
  `${BASE_URL}/api/models${endpoint == null ? '' : `?endpoint=${encodeURIComponent(endpoint)}`}`;

export const login = () => `${BASE_URL}/api/auth/login`;

export const logout = () => `${BASE_URL}/api/auth/logout`;

export const register = () => `${BASE_URL}/api/auth/register`;

export const refreshToken = (retry?: boolean) =>
  `${BASE_URL}/api/auth/refresh${retry === true ? '?retry=true' : ''}`;

export const requestPasswordReset = () => `${BASE_URL}/api/auth/requestPasswordReset`;

export const resetPassword = () => `${BASE_URL}/api/auth/resetPassword`;

export const verifyEmail = () => `${BASE_URL}/api/user/verify`;

export const requestEmailChange = () => `${BASE_URL}/api/user/email/change`;

export const confirmEmailChange = () => `${BASE_URL}/api/user/email/verify`;

// Auth page URLs (for client-side navigation and redirects)
export const loginPage = () => `${BASE_URL}/login`;
export const registerPage = () => `${BASE_URL}/register`;

const REDIRECT_PARAM = 'redirect_to';
const LOGIN_PATH_RE = /(?:^|\/)login(?:\/|$)/;

/**
 * Builds a `/login?redirect_to=...` URL from the given or current location.
 * Returns plain `/login` (no param) when already on a login route to prevent recursive nesting.
 */
export function buildLoginRedirectUrl(pathname?: string, search?: string, hash?: string): string {
  const p = pathname ?? window.location.pathname;
  if (LOGIN_PATH_RE.test(p)) {
    return '/login';
  }
  const s = search ?? window.location.search;
  const h = hash ?? window.location.hash;

  const stripped =
    BASE_URL && (p === BASE_URL || p.startsWith(BASE_URL + '/'))
      ? p.slice(BASE_URL.length) || '/'
      : p;
  const currentPath = `${stripped}${s}${h}`;
  if (!currentPath || currentPath === '/') {
    return '/login';
  }
  return `/login?${REDIRECT_PARAM}=${encodeURIComponent(currentPath)}`;
}

export const resendVerificationEmail = () => `${BASE_URL}/api/user/verify/resend`;

export const mcpReinitialize = (serverName: string) =>
  `${BASE_URL}/api/mcp/${encodePathSegment(serverName)}/reinitialize`;
export const mcpConnectionStatus = () => `${BASE_URL}/api/mcp/connection/status`;
export const mcpAuthValues = (serverName: string) => {
  return `${BASE_URL}/api/mcp/${encodePathSegment(serverName)}/auth-values`;
};

export const cancelMCPOAuth = (serverName: string) => {
  return `${BASE_URL}/api/mcp/oauth/cancel/${encodePathSegment(serverName)}`;
};

export const mcpOAuthStatus = (flowId: string) =>
  `${BASE_URL}/api/mcp/oauth/status/${encodePathSegment(flowId)}`;

export const mcpOAuthBind = (serverName: string) =>
  `${BASE_URL}/api/mcp/${encodePathSegment(serverName)}/oauth/bind`;

export const actionOAuthBind = (actionId: string) =>
  `${BASE_URL}/api/actions/${encodePathSegment(actionId)}/oauth/bind`;

export const config = (context?: StartupConfigContext) =>
  `${BASE_URL}/api/config${buildQuery({ context })}`;

export const prompts = () => `${BASE_URL}/api/prompts`;

export const addPromptToGroup = (groupId: string) => `${getPromptGroup(groupId)}/prompts`;

/** Where agents are served to A2A clients, on any origin that serves this app's API. */
const A2A_PATH = '/api/agents/a2a/v1';

/** The address an A2A client calls an agent at, below the public address of the server. */
export const a2aAgent = (origin: string, agentId: string): string =>
  `${origin.replace(/\/+$/, '')}${A2A_PATH}/${encodePathSegment(agentId)}`;

/** The address an A2A client is set up with: that of the agent's card. */
export const a2aAgentCard = (origin: string, agentId: string): string =>
  `${a2aAgent(origin, agentId)}/agent-card.json`;

export const agents = ({
  path = '',
  options,
}: {
  path?: string | readonly string[];
  options?: object;
}) => {
  let url = `${BASE_URL}/api/agents`;

  if (typeof path === 'string') {
    if (path !== '') {
      const encoded = path.split('/').map(encodePathSegment).join('/');
      if (encoded !== '') {
        url += `/${encoded}`;
      }
    }
  } else {
    const encoded = path.map(encodePathSegment).join('/');
    if (encoded !== '') {
      url += `/${encoded}`;
    }
  }

  if (options && Object.keys(options).length > 0) {
    const queryParams = new URLSearchParams(options as Record<string, string>).toString();
    url += `?${queryParams}`;
  }

  return url;
};

export const chatResume = (base = BASE_URL) => `${base}/api/agents/chat/resume`;
export const fixedScheduleRunStream = (runId: string) =>
  `${BASE_URL}/api/schedules/runs/${encodePathSegment(runId)}/stream`;
export const fixedScheduleStream = (conversationId: string) =>
  `${BASE_URL}/api/agents/chat/fixed/stream/${encodePathSegment(conversationId)}`;

export const liveCompaction = () => `${BASE_URL}/api/agents/chat/compact`;

/** With the id of a chat as `scheduled`, the answer also says what schedules plan for it. */
export const activeJobs = (params: { scheduled?: string } = {}) =>
  `${BASE_URL}/api/agents/chat/active${buildQuery(params)}`;

const agentQueuedTurnsRoot = `${BASE_URL}/api/agents/chat/queued-turns`;
export const agentQueuedTurns = (protocolVersion?: 2 | 3) =>
  protocolVersion == null ? agentQueuedTurnsRoot : `${agentQueuedTurnsRoot}/v${protocolVersion}`;
export const agentQueuedTurnsByConversation = (
  conversationId: string,
  clientRequestIds: string[] = [],
) => {
  const uniqueIds = Array.from(new Set(clientRequestIds)).slice(0, 100);
  const knownIds =
    uniqueIds.length > 0
      ? `&${uniqueIds.map((id) => `clientRequestIds=${encodeURIComponent(id)}`).join('&')}`
      : '';
  return `${agentQueuedTurnsRoot}?conversationId=${encodeURIComponent(conversationId)}${knownIds}`;
};
export const agentQueuedTurn = (queuedTurnId: string) =>
  `${agentQueuedTurnsRoot}/${encodePathSegment(queuedTurnId)}`;

export const mcp = {
  tools: `${BASE_URL}/api/mcp/tools`,
  servers: `${BASE_URL}/api/mcp/servers`,
};

export const mcpServer = (serverName: string) =>
  `${BASE_URL}/api/mcp/servers/${encodePathSegment(serverName)}`;

/** The secrets of an agent, for its editors, or one of them. */
export const agentSecrets = (agentId: string, name?: string): string =>
  agents({
    path: [agentId, 'secrets', ...(name == null ? [] : [name])],
  });

/** The values that the person saved for the secrets of agents. */
export const ownAgentSecrets = (agentId?: string, name?: string): string =>
  agents({
    path: ['secrets', 'mine', ...[agentId, name].filter((id): id is string => id != null)],
  });

export const revertAgentVersion = (agent_id: string) => agents({ path: [agent_id, 'revert'] });

export const files = () => `${BASE_URL}/api/files`;
export const fileCatalog = () => `${files()}/catalog`;
export const fileTrash = () => `${files()}/trash`;
export const trashedFile = (id: string) => `${fileTrash()}/${encodePathSegment(id)}`;
export const restoreTrashedFiles = () => `${fileTrash()}/actions/restore`;
export const restoreFile = (id: string) => `${trashedFile(id)}/restore`;
export const fileUpload = () => `${BASE_URL}/api/files`;
export const fileDelete = () => `${BASE_URL}/api/files`;
/** Resolve only server-authored, backend-relative code output download routes. */
const CODE_OUTPUT_DOWNLOAD_RE =
  /^\/api\/files\/code\/download\/[\w-]{21}\/[\w-]{21}(?:\?[^#\s]*)?$/;

export function codeOutputDownload(target: string, base: string): string | undefined {
  const prefix = new URL(base || '/', 'https://relative.invalid').pathname.replace(/\/+$/, '');
  const stripped = prefix && target.startsWith(`${prefix}/`) ? target.slice(prefix.length) : '';
  const path = CODE_OUTPUT_DOWNLOAD_RE.test(stripped) ? stripped : target;
  if (!CODE_OUTPUT_DOWNLOAD_RE.test(path)) {
    return undefined;
  }
  return `${base}${path}`;
}

export const fileDownload = (userId: string, fileId: string, base = BASE_URL) =>
  `${base}/api/files/download/${encodePathSegment(userId)}/${encodePathSegment(fileId)}`;
/* Deferred-preview lifecycle endpoint. Returns
 * `{ status, text?, textFormat?, previewError? }` so the frontend can
 * poll while background HTML extraction is in flight. See PR #12957. */
export const filePreview = (fileId: string, base = BASE_URL) =>
  `${base}/api/files/${encodePathSegment(fileId)}/preview`;
export const fileConfig = () => `${BASE_URL}/api/files/config`;
/** Owner-scoped usage touch so queued attachments outlive the upload-window TTL. */
export const fileUsage = () => `${BASE_URL}/api/files/usage`;
export const agentFiles = (agentId: string) =>
  `${BASE_URL}/api/files/agent/${encodePathSegment(agentId)}`;

export const images = () => `${files()}/images`;

export const avatar = () => `${images()}/avatar`;

export const speech = () => `${files()}/speech`;

export const speechToText = () => `${speech()}/stt`;

export const textToSpeech = () => `${speech()}/tts`;

export const textToSpeechManual = () => `${textToSpeech()}/manual`;

export const textToSpeechVoices = () => `${textToSpeech()}/voices`;

export const getCustomConfigSpeech = () => `${speech()}/config/get`;

export const getPromptGroup = (_id: string) => `${prompts()}/groups/${encodePathSegment(_id)}`;

export const resolvePromptGroup = (_id: string, version?: number) =>
  `${getPromptGroup(_id)}/resolve${buildQuery({ version })}`;

export const getPromptGroupRevisions = (_id: string) => `${getPromptGroup(_id)}/revisions`;

export const getPromptGroupsWithFilters = (filter: object) => {
  let url = `${prompts()}/groups`;
  // Filter out undefined/null values
  const cleanedFilter = Object.entries(filter).reduce(
    (acc, [key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        acc[key] = value;
      }
      return acc;
    },
    {} as Record<string, string>,
  );

  if (Object.keys(cleanedFilter).length > 0) {
    const queryParams = new URLSearchParams(cleanedFilter).toString();
    url += `?${queryParams}`;
  }
  return url;
};

export const getPromptsWithFilters = (filter: object) => {
  let url = prompts();
  if (Object.keys(filter).length > 0) {
    const queryParams = new URLSearchParams(filter as Record<string, string>).toString();
    url += `?${queryParams}`;
  }
  return url;
};

export const getPrompt = (_id: string) => `${prompts()}/${encodePathSegment(_id)}`;

export const getRandomPrompts = (limit: number, skip: number) =>
  `${prompts()}/random?limit=${encodeURIComponent(String(limit))}&skip=${encodeURIComponent(String(skip))}`;

export const postPrompt = prompts;

export const updatePromptGroup = getPromptGroup;

export const recordPromptGroupUsage = (groupId: string) => `${getPromptGroup(groupId)}/use`;

export const updatePromptLabels = (_id: string) => `${getPrompt(_id)}/labels`;

export const updatePromptTag = (_id: string) => `${getPrompt(_id)}/tags/production`;

export const deletePromptGroup = getPromptGroup;

export const deletePrompt = ({ _id, groupId }: { _id: string; groupId: string }) => {
  return `${getPrompt(_id)}?groupId=${encodeURIComponent(groupId)}`;
};

export const getCategories = () => `${BASE_URL}/api/categories`;

export const getAllPromptGroups = () => `${prompts()}/all`;

/* Scheduled chats */
export const schedules = () => `${BASE_URL}/api/schedules`;
export const schedule = (id: string) => `${schedules()}/${encodePathSegment(id)}`;
/** One page of the caller's runs across their schedules, newest first. */
export const scheduleRuns = (params: { before?: string; limit?: number } = {}) =>
  `${schedules()}/runs${buildQuery(params)}`;
export const fixedSchedulePause = (runId: string) =>
  `${schedules()}/runs/${encodePathSegment(runId)}/pause`;
export const fixedScheduleStop = (runId: string) =>
  `${schedules()}/runs/${encodePathSegment(runId)}/stop`;
export const scheduleMCPConsent = (id: string) => `${schedule(id)}/mcp-consent`;
/** What a schedule of an agent could be allowed, asked before the schedule exists. */
export const scheduleMCPOffer = () => `${schedules()}/mcp-consent/offer`;
export const runSchedule = (id: string) => `${schedule(id)}/run`;
export const scheduleWait = (id: string) => `${schedule(id)}/wait`;

/* Agent event subscriptions */
export const agentEvents = () => `${BASE_URL}/api/agents/events`;
export const agentEventConnections = () => `${agentEvents()}/connections`;
export const agentEventSubscriptions = (agentId?: string) =>
  `${agentEvents()}/subscriptions${buildQuery({ agentId })}`;
export const agentEventSubscription = (id: string) =>
  `${agentEvents()}/subscriptions/${encodePathSegment(id)}`;
export const agentEventSubscriptionGrant = (id: string) => `${agentEventSubscription(id)}/grant`;
/** What a subscription of an agent could be allowed, asked before the subscription exists. */
export const agentEventSubscriptionOffer = () => `${agentEvents()}/subscriptions/offer`;
export const agentEventSubscriptionGrants = () => `${agentEvents()}/subscriptions/grants`;
export const agentEventWatches = (conversationId: string) =>
  `${agentEvents()}/watches${buildQuery({ conversationId })}`;
export const agentEventSubscriptionWatches = (subscription: string): string =>
  `${agentEvents()}/watches${buildQuery({ subscription })}`;
export const agentEventWatch = (id: string) => `${agentEvents()}/watches/${encodePathSegment(id)}`;
export const agentEventSubscriptionRuns = (id: string, limit?: number) =>
  `${agentEventSubscription(id)}/runs${buildQuery({ limit })}`;
export const agentEventSubscriptionReceipt = (id: string, key: string) =>
  `${agentEventSubscription(id)}/runs/${encodePathSegment(key)}`;
export const agentEventSubscriptionActivity = (id: string, before?: string) =>
  `${agentEventSubscription(id)}/activity${buildQuery({ before })}`;
export const agentEventSubscriptionRun = (id: string) => `${agentEventSubscription(id)}/run`;
export const agentEventSubscriptionTest = (id: string) => `${agentEventSubscription(id)}/test`;
export const agentEventActivity = (before?: string) =>
  `${agentEvents()}/activity${buildQuery({ before })}`;
export const agentEventSetupActivity = (before?: string) =>
  `${agentEvents()}/setup/activity${buildQuery({ before })}`;
export const agentEventSetup = () => `${agentEvents()}/setup`;
export const agentEventSetupAccess = () => `${agentEventSetup()}/access`;
export const agentEventSetupConnections = () => `${agentEventSetup()}/connections`;
export const agentEventSetupInstall = () => `${agentEventSetupConnections()}/install`;
export const agentEventSetupConnection = (id: string) =>
  `${agentEventSetupConnections()}/${encodePathSegment(id)}`;
export const agentEventSetupUsage = (id: string) => `${agentEventSetupConnection(id)}/usage`;
export const agentEventSetupSources = () => `${agentEventSetup()}/sources`;
export const agentEventSetupTokens = () => `${agentEventSetup()}/tokens`;
export const agentEventSetupToken = (id: string) =>
  `${agentEventSetupTokens()}/${encodePathSegment(id)}`;
export const agentEventSetupSource = (id: string) =>
  `${agentEventSetupSources()}/${encodePathSegment(id)}`;
export const agentEventSetupSourceRotate = (id: string) => `${agentEventSetupSource(id)}/rotate`;
export const agentEventSetupSourceRetire = (id: string) => `${agentEventSetupSource(id)}/retire`;
export const agentEventDeadLetters = (params: DeadLetterParams = {}) =>
  `${agentEventSetup()}/dead${buildQuery({ ...params })}`;
export const agentEventDeadLetter = (id: string) =>
  `${agentEventSetup()}/dead/${encodePathSegment(id)}`;
export const agentEventDeadLetterRequeue = (id: string) => `${agentEventDeadLetter(id)}/requeue`;

/* Skills */
export const skills = () => `${BASE_URL}/api/skills`;
export const importGitHubSkill = () => `${skills()}/import/github`;
export const importSkill = () => `${skills()}/import`;

export const getSkill = (id: string) => `${skills()}/${encodePathSegment(id)}`;

export const listSkillsWithFilters = (
  filter: Record<string, string | number | undefined | null>,
) => {
  const cleaned = Object.entries(filter).reduce(
    (acc, [key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        acc[key] = String(value);
      }
      return acc;
    },
    {} as Record<string, string>,
  );
  const query =
    Object.keys(cleaned).length > 0 ? `?${new URLSearchParams(cleaned).toString()}` : '';
  return `${skills()}${query}`;
};

export const skillFiles = (id: string) => `${getSkill(id)}/files`;

export const skillFile = (id: string, relativePath: string) =>
  `${skillFiles(id)}/${encodePathSegment(relativePath)}`;

export const skillRevisions = (id: string) => `${getSkill(id)}/revisions`;

export const skillRevision = (id: string, revisionId: string) =>
  `${skillRevisions(id)}/${encodePathSegment(revisionId)}`;

export const restoreSkillRevision = (id: string, revisionId: string) =>
  `${skillRevision(id, revisionId)}/restore`;

export const skillSuggestions = (id: string) => `${getSkill(id)}/suggestions`;

export const skillSuggestion = (id: string, suggestionId: string) =>
  `${skillSuggestions(id)}/${encodePathSegment(suggestionId)}`;

export const approveSkillSuggestion = (id: string, suggestionId: string) =>
  `${skillSuggestion(id, suggestionId)}/approve`;

/* Artifact library */
export const artifacts = (params: TArtifactListParams = {}) =>
  `${BASE_URL}/api/artifacts${buildQuery({ ...params })}`;
export const artifact = (id: string) => `${artifacts()}/${encodePathSegment(id)}`;
export const artifactEmbeds = () => `${artifacts()}/embeds`;
export const artifactArchive = (id: string) => `${artifact(id)}/archive`;
export const artifactCopy = (id: string) => `${artifact(id)}/copy`;
export const artifactLink = (id: string) => `${artifact(id)}/link`;
export const publicArtifact = (linkId: string) =>
  `${BASE_URL}/api/share/artifact/${encodePathSegment(linkId)}`;
export const publicArtifactEmbeds = (linkId: string) => `${publicArtifact(linkId)}/embeds`;
export const publicArtifactCheck = (linkId: string) => `${publicArtifact(linkId)}/check`;
export const artifactVersions = (id: string, params: TArtifactVersionListParams = {}) =>
  `${artifact(id)}/versions${buildQuery({ ...params })}`;
export const artifactVersion = (id: string, version: TArtifactVersionRef) =>
  `${artifactVersions(id)}/${encodePathSegment(String(version))}`;
export const artifactView = (id: string, version: TArtifactVersionRef) =>
  `${artifactVersion(id, version)}/view`;
export const artifactHidden = (id: string, version: TArtifactVersionRef) =>
  `${artifactVersion(id, version)}/embeds`;
export const artifactReport = (id: string, number: number) =>
  `${artifactVersion(id, number)}/report`;

export const artifactMarkup = (id: string, number: number) =>
  `${artifactVersion(id, number)}/markup`;
export const artifactNotes = (id: string) => `${artifact(id)}/notes`;
export const artifactNoteNames = (id: string) => `${artifact(id)}/note-names`;
export const artifactNote = (id: string, noteId: string) =>
  `${artifactNotes(id)}/${encodePathSegment(noteId)}`;
export const artifactVersionNotes = (id: string, number: number) =>
  `${artifactVersion(id, number)}/notes`;
export const artifactCalls = (id: string, number: number) => `${artifactVersion(id, number)}/calls`;
export const artifactQuestion = (id: string, number: number) =>
  `${artifactVersion(id, number)}/consent`;
export const artifactConsent = (id: string) => `${artifact(id)}/consent`;
export const artifactFile = (id: string, number: number, path: string) =>
  `${artifactVersion(id, number)}/files/${path.split('/').map(encodePathSegment).join('/')}`;

export const insights = () => `${BASE_URL}/api/insights`;
export const usage = () => `${insights()}/usage`;
export const insightsAccess = () => `${insights()}/access`;
export const insightsConversations = () => `${insights()}/conversations`;

/* Conversation traces */
export const conversationTrace = (conversationId: string) =>
  `${BASE_URL}/api/traces/${encodePathSegment(conversationId)}`;
export const conversationTraceAvailability = (conversationId: string) =>
  `${conversationTrace(conversationId)}/availability`;
export const conversationTraceRecords = (conversationId: string, cursor?: string) =>
  `${conversationTrace(conversationId)}/records${
    cursor ? `?${new URLSearchParams({ cursor }).toString()}` : ''
  }`;
export const conversationTraceRecord = (
  conversationId: string,
  recordId: string,
  messageId: string,
  sourceId?: string,
) =>
  `${conversationTrace(conversationId)}/records/${encodePathSegment(recordId)}?${new URLSearchParams(
    { message: messageId, ...(sourceId ? { source: sourceId } : {}) },
  ).toString()}`;

export const adminSkillsSync = () => `${BASE_URL}/api/admin/skills/sync`;
export const adminSkillsSyncStatus = () => `${adminSkillsSync()}/status`;
export const adminSkillsSyncRun = () => `${adminSkillsSync()}/run`;
export const adminSkillsSyncCredential = (credentialKey: string) =>
  `${adminSkillsSync()}/credentials/${encodePathSegment(credentialKey)}`;

/**
 * Skill filesystem tree (phase 2). URL shape mirrors the original UI PR so
 * the tree hooks keep their call surface. `path` is pre-encoded by the
 * caller (e.g. `${nodeId}/content`).
 */
export const skillTree = ({
  skillId,
  path = '',
}: {
  skillId: string;
  path?: string | readonly string[];
}) => {
  let url = `${BASE_URL}/api/skills/${encodePathSegment(skillId)}/tree`;
  if (typeof path === 'string') {
    if (path) {
      for (const segment of path.split('/')) {
        if (DOT_SEGMENT_RE.test(segment)) {
          throw new Error(`Invalid path segment: "${segment}"`);
        }
      }
      url += `/${path}`;
    }
  } else {
    const encoded = path.map(encodePathSegment).join('/');
    if (encoded !== '') {
      url += `/${encoded}`;
    }
  }
  return url;
};

/* Skill active states (per-user overrides) */
export const skillStates = () => `${BASE_URL}/api/user/settings/skills/active`;

/* Langfuse connection (admin) */
export const adminLangfuseConnection = () => `${BASE_URL}/api/admin/langfuse/connection`;
export const adminLangfuseConnectionTest = () => `${adminLangfuseConnection()}/test`;
export const adminLangfuseSessionLink = (conversationId: string) =>
  `${adminLangfuseConnection()}/session/${encodePathSegment(conversationId)}`;
export const adminLangfusePromptSync = () => `${BASE_URL}/api/admin/langfuse/prompt-sync`;
export const adminLangfusePrompts = (params: t.TLangfusePromptListParams = {}) =>
  `${BASE_URL}/api/admin/langfuse/prompts${buildQuery(params)}`;
export const adminLangfuseSyncPrompts = () => `${BASE_URL}/api/admin/langfuse/prompts/sync`;
export const adminLangfusePrompt = (name: string, version?: number) =>
  `${BASE_URL}/api/admin/langfuse/prompts/${encodePathSegment(name)}${buildQuery({ version })}`;

/* Dead letters of the agent trigger queue (admin) */
export const adminDeadLetters = (params: DeadLetterParams = {}) =>
  `${BASE_URL}/api/admin/events/dead${buildQuery({ ...params })}`;
export const adminDeadLetter = (id: string) =>
  `${BASE_URL}/api/admin/events/dead/${encodePathSegment(id)}`;
export const adminDeadLetterRequeue = (id: string) => `${adminDeadLetter(id)}/requeue`;

/* Connections of agent events: installs of the GitHub App bound to the tenant (admin) */
export const adminEventConnections = () => `${BASE_URL}/api/admin/events/connections`;
export const adminEventConnectionInstall = () => `${adminEventConnections()}/install`;
export const adminEventConnection = (id: string) =>
  `${adminEventConnections()}/${encodePathSegment(id)}`;

/* Combined Pinned-section display order: favorite and pinned-chat entry keys interleaved. */
export const pinnedOrder = () => `${BASE_URL}/api/user/settings/pinned-order`;

/* Tool favorites (starred marketplace items) */
export const toolFavorites = () => `${BASE_URL}/api/user/settings/favorites/tools`;
export const toolFavorite = (itemType: string, itemId: string) =>
  `${toolFavorites()}/${encodePathSegment(itemType)}/${encodePathSegment(itemId)}`;

/* Roles */
export const roles = () => `${BASE_URL}/api/roles`;
export const adminRoles = () => `${BASE_URL}/api/admin/roles`;
export const getRole = (roleName: string) => `${roles()}/${encodePathSegment(roleName)}`;
export const updatePromptPermissions = (roleName: string) => `${getRole(roleName)}/prompts`;
export const updateMemoryPermissions = (roleName: string) => `${getRole(roleName)}/memories`;
export const updateAgentPermissions = (roleName: string) => `${getRole(roleName)}/agents`;
export const updatePeoplePickerPermissions = (roleName: string) =>
  `${getRole(roleName)}/people-picker`;
export const updateMCPServersPermissions = (roleName: string) => `${getRole(roleName)}/mcp-servers`;
export const updateRemoteAgentsPermissions = (roleName: string) =>
  `${getRole(roleName)}/remote-agents`;

export const updateMarketplacePermissions = (roleName: string) =>
  `${getRole(roleName)}/marketplace`;
export const updateSkillPermissions = (roleName: string) => `${getRole(roleName)}/skills`;

/* Conversation Tags */
export const conversationTags = (tag?: string) =>
  `${BASE_URL}/api/tags${tag != null && tag ? `/${encodePathSegment(tag)}` : ''}`;

export const addTagToConversation = (conversationId: string) =>
  `${conversationTags()}/convo/${encodePathSegment(conversationId)}`;

export const userTerms = () => `${BASE_URL}/api/user/terms`;
export const acceptUserTerms = () => `${BASE_URL}/api/user/terms/accept`;
export const banner = () => `${BASE_URL}/api/banner`;

// Message Feedback
export const feedback = (conversationId: string, messageId: string) =>
  `${BASE_URL}/api/messages/${encodePathSegment(conversationId)}/${encodePathSegment(messageId)}/feedback`;

// Rating of a tool call
export const toolRating = (conversationId: string, messageId: string) =>
  `${BASE_URL}/api/messages/${encodePathSegment(conversationId)}/${encodePathSegment(messageId)}/rating`;

// Two-Factor Endpoints
export const enableTwoFactor = () => `${BASE_URL}/api/auth/2fa/enable`;
export const enableTwoFactorSetup = () => `${BASE_URL}/api/auth/2fa/setup`;
export const confirmTwoFactorSetup = () => `${BASE_URL}/api/auth/2fa/setup/confirm`;
export const acknowledgeTwoFactorSetup = () => `${BASE_URL}/api/auth/2fa/setup/acknowledge`;
export const finalizeTwoFactorSetup = () => `${BASE_URL}/api/auth/2fa/setup/finalize`;
export const cancelTwoFactorSetup = () => `${BASE_URL}/api/auth/2fa/setup/cancel`;
export const verifyTwoFactor = () => `${BASE_URL}/api/auth/2fa/verify`;
export const confirmTwoFactor = () => `${BASE_URL}/api/auth/2fa/confirm`;
export const disableTwoFactor = () => `${BASE_URL}/api/auth/2fa/disable`;
export const regenerateBackupCodes = () => `${BASE_URL}/api/auth/2fa/backup/regenerate`;
export const verifyTwoFactorTemp = () => `${BASE_URL}/api/auth/2fa/verify-temp`;

// Passkey (WebAuthn) Endpoints
export const passkeys = () => `${BASE_URL}/api/auth/passkey`;
export const passkey = (passkeyId: string) => `${passkeys()}/${encodePathSegment(passkeyId)}`;
export const passkeyRegistrationOptions = () => `${passkeys()}/register/options`;
export const passkeyRegistrationVerify = () => `${passkeys()}/register/verify`;
export const passkeyLoginOptions = () => `${passkeys()}/login/options`;
export const passkeyLoginVerify = () => `${passkeys()}/login/verify`;

/* Memories */
export const memories = () => `${BASE_URL}/api/memories`;
export const memory = (key: string, agentId?: string) =>
  `${memories()}/${encodePathSegment(key)}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`;
export const memoryById = (id: string, agentId?: string) =>
  `${memories()}/id/${encodePathSegment(id)}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`;
export const memoryPreferences = () => `${memories()}/preferences`;

export const searchPrincipals = (params: q.PrincipalSearchParams) => {
  const { q: query, limit, types } = params;
  let url = `${BASE_URL}/api/permissions/search-principals?q=${encodeURIComponent(query)}`;

  if (limit !== undefined) {
    url += `&limit=${encodeURIComponent(String(limit))}`;
  }

  if (types && types.length > 0) {
    url += `&types=${types.map((type) => encodeURIComponent(type)).join(',')}`;
  }

  return url;
};

export const getAccessRoles = (resourceType: ResourceType) =>
  `${BASE_URL}/api/permissions/${encodePathSegment(resourceType)}/roles`;

export const getResourcePermissions = (resourceType: ResourceType, resourceId: string) =>
  `${BASE_URL}/api/permissions/${encodePathSegment(resourceType)}/${encodePathSegment(resourceId)}`;

export const updateResourcePermissions = (resourceType: ResourceType, resourceId: string) =>
  `${BASE_URL}/api/permissions/${encodePathSegment(resourceType)}/${encodePathSegment(resourceId)}`;

export const getEffectivePermissions = (resourceType: ResourceType, resourceId: string) =>
  `${BASE_URL}/api/permissions/${encodePathSegment(resourceType)}/${encodePathSegment(resourceId)}/effective`;

export const getAllEffectivePermissions = (resourceType: ResourceType) =>
  `${BASE_URL}/api/permissions/${encodePathSegment(resourceType)}/effective/all`;

// SharePoint picker and file download
export const graphToken = (scopes: string) =>
  `${BASE_URL}/api/auth/graph-token?scopes=${encodeURIComponent(scopes)}`;

export const sharePointDownload = (driveId: string, itemId: string) =>
  `${BASE_URL}/api/auth/sharepoint-download?${new URLSearchParams({ driveId, itemId })}`;

export const resetToolApprovalGrants = (): string => `${BASE_URL}/api/agents/tools/approvals/reset`;
