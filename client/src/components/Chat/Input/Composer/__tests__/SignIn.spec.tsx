import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { isSubmittingFamily } from '@librechat/chat/react';
import { act, render, screen } from '@testing-library/react';
import type { MCPServerStatus, MCPServersListResponse } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { MCPConnectionView } from '~/hooks/MCP/connection';
import { getMCPConnectionView } from '~/hooks/MCP/connection';
import { resetMCPStateAtom } from '~/store/mcp';
import SignIn from '../SignIn';

let mockAgent: { mcpServerNames: string[] } | undefined;
let mockReady = true;
let mockCanUseMcp = true;
let mockViews: Record<string, MCPConnectionView> = {};
let mockServers: MCPServersListResponse = {};
const mockConnect = jest.fn();
const mockStatusQuery = jest.fn();
const mockRefetch = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: undefined }),
  useGetAgentByIdQuery: (_id: unknown, config: { enabled: boolean }) => ({
    data: config.enabled ? mockAgent : undefined,
  }),
  useMCPConnectionStatusQuery: (config: { enabled: boolean }) => {
    mockStatusQuery(config.enabled);
    return { refetch: mockRefetch };
  },
}));
jest.mock('~/hooks', () => ({
  useCanUseMCP: () => mockCanUseMcp,
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${values['0']}` : key,
  useCatalogReady: () => mockReady,
  useMCPServerManager: () => ({
    connectServer: mockConnect,
    connectionViews: mockViews,
    availableMCPServersMap: mockServers,
  }),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/components/MCP/MCPConfigDialog', () => ({
  __esModule: true,
  default: ({
    serverName,
    onOpenChange,
  }: {
    serverName: string;
    onOpenChange: (open: boolean) => void;
  }) => (
    <div role="dialog" aria-label={serverName}>
      <button aria-label="close dialog" onClick={() => onOpenChange(false)} />
    </div>
  ),
}));

const needed: MCPServerStatus = {
  requiresOAuth: true,
  connectionState: 'disconnected',
  authorizationState: 'needs_authorization',
};
const never = () => getMCPConnectionView(needed);
const ended = () => getMCPConnectionView({ ...needed, signInEnded: true });
const signedIn = () =>
  getMCPConnectionView({
    requiresOAuth: true,
    connectionState: 'connected',
    authorizationState: 'authorized',
    connectionStateSource: 'authorization',
  });

const onDone = jest.fn();
const server = (serverName: string, title: string) => ({
  type: 'streamable-http' as const,
  url: 'https://mcp.example.com',
  serverName,
  title,
});

let session = createStore();

function show({
  agentId,
  mcp = ['linear', 'github'],
  showTools = agentId == null,
}: { agentId?: string; mcp?: string[]; showTools?: boolean } = {}) {
  const conversation: Partial<TConversation> = { conversationId: 'c1', agent_id: agentId };
  /** A fresh object each time: the component is memoized, and its hooks are mocked. */
  const tree = () => (
    <Provider store={session}>
      <SignIn
        index={0}
        conversation={{ ...conversation } as TConversation}
        chosen={mcp}
        showTools={showTools}
        onDone={onDone}
      />
    </Provider>
  );
  const { rerender } = render(tree());
  return () => rerender(tree());
}

const line = () => screen.getByRole('status');
const signIn = (name: string) =>
  screen.getByRole('button', { name: `com_ui_mcp_sign_in_server:${name}` });

beforeEach(() => {
  jest.clearAllMocks();
  mockRefetch.mockReset();
  session = createStore();
  mockAgent = undefined;
  mockReady = true;
  mockCanUseMcp = true;
  mockViews = {};
  mockServers = { linear: server('linear', 'Linear'), github: server('github', 'GitHub') };
});

describe('SignIn', () => {
  it('names the server whose sign-in ended', () => {
    mockViews = { linear: ended(), github: signedIn() };
    show();
    expect(line()).toHaveTextContent('com_ui_mcp_sign_in_ended:Linear');
    expect(signIn('Linear')).toBeVisible();
  });

  it('names several servers in one line', () => {
    mockViews = { linear: ended(), github: ended() };
    show();
    expect(line()).toHaveTextContent('com_ui_mcp_sign_ins_ended:Linear and GitHub');
  });

  it.each([
    ['never signed in to', () => (mockViews = { linear: never() })],
    ['with an unknown status', () => (mockViews = {})],
    ['this person cannot open', () => ((mockViews = { linear: ended() }), (mockServers = {}))],
  ])('says nothing about a server %s', (_name, arrange) => {
    arrange();
    show();
    expect(line()).toBeEmptyDOMElement();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says nothing about a server that this chat does not use', () => {
    mockViews = { linear: ended() };
    show({ mcp: ['github'] });
    expect(line()).toBeEmptyDOMElement();
  });

  it('asks for the status itself only in a chat whose agent has servers', () => {
    mockViews = { linear: ended() };
    show();
    expect(mockStatusQuery).toHaveBeenLastCalledWith(false);

    mockAgent = { mcpServerNames: [] };
    show({ agentId: 'agent_1' });
    expect(mockStatusQuery).toHaveBeenLastCalledWith(false);

    mockAgent = { mcpServerNames: ['linear'] };
    mockReady = false;
    show({ agentId: 'agent_1' });
    expect(mockStatusQuery).toHaveBeenLastCalledWith(false);

    mockReady = true;
    show({ agentId: 'agent_1' });
    expect(mockStatusQuery).toHaveBeenLastCalledWith(true);

    mockCanUseMcp = false;
    show({ agentId: 'agent_1' });
    expect(mockStatusQuery).toHaveBeenLastCalledWith(false);
    act(() => session.set(isSubmittingFamily(0), true));
    act(() => session.set(isSubmittingFamily(0), false));
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('reads the status once more when an answer ends, and shows a sign-in that ended meanwhile', () => {
    mockAgent = { mcpServerNames: ['linear'] };
    mockViews = { linear: signedIn() };
    const update = show({ agentId: 'agent_1' });
    expect(line()).toBeEmptyDOMElement();

    act(() => session.set(isSubmittingFamily(0), true));
    update();
    expect(mockRefetch).not.toHaveBeenCalled();

    mockRefetch.mockImplementation(() => (mockViews = { linear: ended() }));
    act(() => session.set(isSubmittingFamily(0), false));
    update();
    update();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(line()).toHaveTextContent('com_ui_mcp_sign_in_ended:Linear');
  });

  it.each([
    ['whose agent has no servers', 0, []],
    ['when the answer was in another pane', 1, ['linear']],
  ])('does not read the status again in a chat %s', (_name, pane, mcpServerNames) => {
    mockAgent = { mcpServerNames };
    show({ agentId: 'agent_1' });
    act(() => session.set(isSubmittingFamily(pane), true));
    act(() => session.set(isSubmittingFamily(pane), false));
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('reads the servers of the agent, not those chosen for other chats', () => {
    mockAgent = { mcpServerNames: ['github'] };
    mockViews = { linear: ended(), github: ended() };
    show({ agentId: 'agent_1' });
    expect(line()).toHaveTextContent('com_ui_mcp_sign_in_ended:GitHub');
  });

  it('covers the servers of a model spec that hides the tools of the message box', () => {
    mockViews = { linear: ended() };
    show({ showTools: false });
    expect(line()).toHaveTextContent('com_ui_mcp_sign_in_ended:Linear');
    expect(mockStatusQuery).toHaveBeenLastCalledWith(true);
  });

  it('signs in from the line, which then goes away', async () => {
    mockViews = { linear: ended() };
    const update = show();
    await userEvent.click(signIn('Linear'));
    expect(screen.getByRole('dialog', { name: 'linear' })).toBeVisible();
    expect(mockConnect).toHaveBeenCalledWith('linear');
    expect(onDone).not.toHaveBeenCalled();

    mockViews = { linear: signedIn() };
    update();
    expect(line()).toBeEmptyDOMElement();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('opens the dialog without connecting while there are values to fill in', async () => {
    const customUserVars = { KEY: { title: 'Key', description: '' } };
    mockServers = { linear: { ...server('linear', 'Linear'), customUserVars } };
    mockViews = { linear: ended() };
    show();
    await userEvent.click(signIn('Linear'));
    expect(screen.getByRole('dialog', { name: 'linear' })).toBeVisible();
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('stays when the dialog is closed without a sign-in', async () => {
    mockViews = { linear: ended() };
    show();
    await userEvent.click(signIn('Linear'));
    await userEvent.click(screen.getByRole('button', { name: 'close dialog' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(line()).toHaveTextContent('com_ui_mcp_sign_in_ended:Linear');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('leaves the focus alone when the line goes away by itself', () => {
    mockViews = { linear: ended() };
    const update = show();
    mockViews = { linear: signedIn() };
    update();
    expect(line()).toBeEmptyDOMElement();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('shows the line to the next person after one who closed it signs out', async () => {
    mockViews = { linear: ended() };
    show();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_dismiss' }));
    expect(line()).toBeEmptyDOMElement();
    act(() => session.set(resetMCPStateAtom));
    expect(line()).toHaveTextContent('com_ui_mcp_sign_in_ended:Linear');
  });

  it('stays closed until the sign-in works and ends once more', async () => {
    mockViews = { linear: ended() };
    const update = show();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_dismiss' }));
    expect(line()).toBeEmptyDOMElement();
    expect(onDone).toHaveBeenCalledTimes(1);

    mockViews = { linear: ended() };
    update();
    expect(line()).toBeEmptyDOMElement();

    mockViews = { linear: signedIn() };
    update();
    mockViews = { linear: ended() };
    update();
    expect(line()).toHaveTextContent('com_ui_mcp_sign_in_ended:Linear');
  });
});
