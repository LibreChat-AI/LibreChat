import { atom } from 'jotai';
import { atomFamily, atomWithStorage } from 'jotai/utils';
import { Constants, LocalStorageKeys } from 'librechat-data-provider';
import { createAccountLocalStorage, createTabIsolatedStorage } from './jotai-utils';

/**
 * Tab-isolated storage for MCP values — prevents cross-tab sync so that
 * each tab's MCP server selections are independent (especially for new chats
 * which all share the same `LAST_MCP_new` localStorage key).
 */
const mcpTabIsolatedStorage = createTabIsolatedStorage<string[]>();

/**
 * Creates a storage atom for MCP values per conversation
 * Uses atomFamily to create unique atoms for each conversation ID
 */
export const mcpValuesAtomFamily = atomFamily((conversationId: string | null) => {
  const key = conversationId ?? Constants.NEW_CONVO;
  const storageKey = `${LocalStorageKeys.LAST_MCP_}${key}`;

  return atomWithStorage<string[]>(storageKey, [], mcpTabIsolatedStorage, { getOnInit: true });
});

/**
 * Global storage atom for MCP pinned state (shared across all conversations).
 * Unpinned until `interface.defaultPinnedTools` seeds it or the user pins it, like
 * the built-in tools: the pin puts the MCP Servers chip on the composer bar.
 */
export const mcpPinnedAtom = atomWithStorage<boolean>(
  LocalStorageKeys.PIN_MCP_,
  false,
  createAccountLocalStorage<boolean>(),
  {
    getOnInit: true,
  },
);

/** Fixed codes, so no server or provider text reaches the user. */
export type MCPFailure =
  | 'save'
  | 'disconnect'
  | 'remove'
  | 'rejected'
  | 'sign_in'
  | 'refused'
  | 'unconfirmed'
  | 'declined'
  | 'cancelled'
  | 'timeout'
  | 'connect';

/**
 * Server initialization state - shared globally so chat dropdown and settings panel
 * both see the same OAuth/initialization state.
 *
 * This enables canceling OAuth from either location.
 */
export interface MCPServerInitState {
  isInitializing: boolean;
  isCancellable: boolean;
  oauthUrl: string | null;
  oauthStartTime: number | null;
  /** Last initialize attempt reported a request-scoped server whose connection
   * is deferred to the next chat turn (runtime body placeholders) — its tools
   * cannot be enumerated up front. Consumers attach such servers wholesale via
   * the `mcp_all` wildcard instead of waiting for a tool list. */
  connectionDeferred: boolean;
  /** Why the last operation on this server failed; the server's dialog says it. */
  failure: MCPFailure | null;
  /** The save in progress. Whoever clears or replaces it ends that save's claim on this entry. */
  attempt: string | null;
  /** The removal in progress, with the same claim on this entry as a save. */
  removing: string | null;
}

const defaultServerInitState: MCPServerInitState = {
  isInitializing: false,
  isCancellable: false,
  oauthUrl: null,
  oauthStartTime: null,
  connectionDeferred: false,
  failure: null,
  attempt: null,
  removing: null,
};

/**
 * Global atom for MCP server initialization states.
 * Keyed by server name.
 */
export const mcpServerInitStatesAtom = atom<Record<string, MCPServerInitState>>({});

/**
 * Helper to get or create a server's init state
 */
export const getServerInitState = (
  states: Record<string, MCPServerInitState>,
  serverName: string,
): MCPServerInitState => {
  return states[serverName] || defaultServerInitState;
};

/** The server whose dialog is open: it reports outcomes itself, so they need no toast. */
export const mcpDialogServerAtom = atom<string | null>(null);

/** Session connection evidence, fenced by the latest explicit Connect operation. */
export interface MCPConnectResult {
  id: string;
  configKey: string;
  requestedConfigurationUpdatedAt?: number;
  configurationUpdatedAt?: number;
  /** Browser monotonic time; only newer status reads can prove recovery. */
  settledAt?: number;
  state: 'connecting' | 'connected' | 'error';
  authorizationGeneration?: string;
}

export const mcpConnectResultsAtom = atom<Record<string, MCPConnectResult>>({});

/** Servers whose "sign-in ended" line was closed. One leaves the list once its sign-in works again,
 *  so the line returns if that sign-in ends later. */
export const mcpClosedSignInsAtom = atom<readonly string[]>([]);

/** Clearing the map also fences late callbacks from the session that just ended. */
export const resetMCPStateAtom = atom(null, (_get, set) => {
  set(mcpServerInitStatesAtom, {});
  set(mcpConnectResultsAtom, {});
  set(mcpClosedSignInsAtom, []);
});
