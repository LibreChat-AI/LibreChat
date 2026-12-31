import React from 'react';
import { Provider } from 'jotai';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { Constants, dataService } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  MCPServerStatus,
  TUpdateUserPlugins,
  MCPAuthValuesResponse,
  MCPServersListResponse,
  MCPReinitializeResponse,
} from 'librechat-data-provider';
import MCPConfigDialog from '../MCPConfigDialog';

/** The module's own object is sealed, so its requests are replaced in a copy. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

const mockSave = jest.fn<Promise<unknown>, [TUpdateUserPlugins]>();
const mockCancel = jest.fn();
const mockConnect = jest.fn<Promise<MCPReinitializeResponse>, [string]>();
jest.mock('librechat-data-provider/react-query', () => ({
  ...jest.requireActual('librechat-data-provider/react-query'),
  useUpdateUserPluginsMutation: () => ({ mutateAsync: mockSave }),
  useReinitializeMCPServerMutation: () => ({ mutateAsync: mockConnect }),
  useCancelMCPOAuthMutation: () => ({ mutate: mockCancel }),
  useGetAllEffectivePermissionsQuery: () => ({ data: {} }),
}));

const mockShowToast = jest.fn();
const mockUser = { id: 'user', tenantId: 'tenant' };

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
  useCopyToClipboard: () => jest.fn(),
  useMCPServerManager: (options: unknown) =>
    jest.requireActual('~/hooks/MCP/useMCPServerManager').useMCPServerManager(options),
  useMCPConnectionStatus: (options: unknown) =>
    jest.requireActual('~/hooks/MCP/useMCPConnectionStatus').useMCPConnectionStatus(options),
  useAuthContext: () => ({ user: mockUser }),
  useHasAccess: () => true,
  useCatalogReady: () => true,
  useMCPSelect: () => ({ mcpValues: [], setMCPValues: jest.fn() }),
}));

const KEY = { title: 'API key', description: 'From your account page' };
const TEAM = { title: 'Team', description: '', sensitive: false, optional: true };

/** What the server holds; the mocked requests read and change it. */
let servers: MCPServersListResponse;
let live: Record<string, MCPServerStatus>;
let saved: MCPAuthValuesResponse;

const connects = async (serverName: string): Promise<MCPReinitializeResponse> => {
  live = { ...live, [serverName]: { requiresOAuth: false, connectionState: 'connected' } };
  return { success: true, message: '', serverName };
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function open(serverName = 'docs', saveAgent?: () => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  const tree = (name: string, isOpen = true) => (
    <RecoilRoot>
      <Provider>
        <QueryClientProvider client={client}>
          <form onSubmit={saveAgent}>
            <MCPConfigDialog serverName={name} isOpen={isOpen} onOpenChange={jest.fn()} />
          </form>
        </QueryClientProvider>
      </Provider>
    </RecoilRoot>
  );
  const view = render(tree(serverName));
  return { show: (name: string, isOpen?: boolean) => view.rerender(tree(name, isOpen)) };
}

const button = (name: string) => screen.findByRole('button', { name });
const changes = () => mockSave.mock.calls.map(([payload]) => payload.auth);

describe('MCPConfigDialog', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    servers = {
      docs: {
        type: 'streamable-http',
        url: 'https://docs.example.test',
        title: 'Team Docs',
        customUserVars: { KEY, TEAM },
      },
      other: { type: 'streamable-http', url: 'https://other.example.test', title: 'Other' },
    } as unknown as MCPServersListResponse;
    live = {
      docs: { requiresOAuth: false, connectionState: 'disconnected' },
      other: { requiresOAuth: false, connectionState: 'disconnected' },
    };
    saved = { success: true, serverName: 'docs', authValueFlags: {}, authValues: {} };
    jest.spyOn(dataService, 'getMCPServers').mockImplementation(async () => servers);
    jest.spyOn(dataService, 'getMCPTools').mockResolvedValue({ servers: {} });
    jest.spyOn(dataService, 'getStartupConfig').mockResolvedValue({} as never);
    jest
      .spyOn(dataService, 'getMCPConnectionStatus')
      .mockImplementation(async () => ({ success: true, connectionStatus: live }));
    jest.spyOn(dataService, 'getMCPAuthValues').mockImplementation(async () => saved);
    mockConnect.mockImplementation(connects);
    mockSave.mockImplementation(async ({ action, auth }) => {
      if (action === 'uninstall') {
        saved = { ...saved, authValueFlags: {}, authValues: {}, signedIn: false };
        live = { docs: { requiresOAuth: false, connectionState: 'disconnected' } };
        return {};
      }
      for (const [name, value] of Object.entries(auth ?? {})) {
        saved = {
          ...saved,
          authValueFlags: { ...saved.authValueFlags, [name]: value != null },
        };
      }
      return {};
    });
  });

  it('gives focus back to the button that opened it', async () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const { show } = open();
    await waitFor(() => expect(opener).not.toHaveFocus());
    show('docs', false);

    await waitFor(() => expect(opener).toHaveFocus());
    opener.remove();
  });

  it('can cancel a sign-in that was begun elsewhere, or start it again', async () => {
    live = { ...live, other: { requiresOAuth: true, connectionState: 'connecting' } };
    open('other');

    await userEvent.click(await button('Cancel'));
    expect(mockCancel).toHaveBeenCalledWith('other', expect.anything());

    await userEvent.click(await button('Show sign-in link'));
    expect(mockConnect).toHaveBeenCalledWith('other');
  });

  it('saves the typed values and connects without submitting the enclosing agent draft', async () => {
    const saveAgent = jest.fn();
    open('docs', saveAgent);
    await userEvent.type(await screen.findByLabelText('API key'), 'secret-1');
    await userEvent.click(await button('Connect'));

    expect(await button('Reconnect')).toBeEnabled();
    expect(changes()).toEqual([{ KEY: 'secret-1' }]);
    expect(saveAgent).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Connected');
    expect(screen.queryByDisplayValue('secret-1')).not.toBeInTheDocument();
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it('keeps the typed value and does not connect when the save fails', async () => {
    mockSave.mockRejectedValueOnce(new Error('offline'));
    open();
    await userEvent.type(await screen.findByLabelText('API key'), 'secret-1');
    await userEvent.click(await button('Connect'));

    expect(await screen.findByText("Couldn't save. Try again.")).toBeInTheDocument();
    expect(mockConnect).not.toHaveBeenCalled();

    await userEvent.click(await button('Connect'));
    expect(await button('Reconnect')).toBeInTheDocument();
    expect(changes()).toEqual([{ KEY: 'secret-1' }, { KEY: 'secret-1' }]);
  });

  it('sends nothing while a required value is missing, and points to it', async () => {
    open();
    const field = await screen.findByLabelText('API key');
    await userEvent.type(field, '   ');
    await userEvent.click(await button('Connect'));

    expect(field).toHaveFocus();
    expect(field).toBeInvalid();
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('ignores a second press while the first one runs', async () => {
    const pending = deferred<unknown>();
    mockSave.mockReturnValueOnce(pending.promise);
    open();
    const field = await screen.findByLabelText('API key');
    await userEvent.type(field, 'secret-1');
    await userEvent.type(field, '{Enter}{Enter}');

    expect(await button('Connect')).toBeDisabled();
    await act(async () => pending.resolve({}));
    expect(await button('Reconnect')).toBeInTheDocument();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it('says that the server refused the values, which stay saved', async () => {
    mockConnect.mockResolvedValueOnce({
      success: false,
      message: 'raw provider text',
      serverName: 'docs',
      failureReason: 'credentials_rejected',
    });
    open();
    await userEvent.type(await screen.findByLabelText('API key'), 'wrong');
    await userEvent.click(await button('Connect'));

    expect(
      await screen.findByText('Team Docs refused these values. Check them and try again.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/raw provider text/)).not.toBeInTheDocument();
    expect(await button('Remove saved values')).toBeEnabled();
  });

  it('shows a saved plain value and sends only what changed', async () => {
    live.docs.connectionState = 'connected';
    saved = { ...saved, authValueFlags: { KEY: true, TEAM: true }, authValues: { TEAM: 'red' } };
    open();
    const team = await screen.findByDisplayValue('red');
    expect(await button('Reconnect')).toBeInTheDocument();

    await userEvent.clear(team);
    await userEvent.type(team, 'blue');
    await userEvent.click(await button('Save'));
    await waitFor(() => expect(changes()).toEqual([{ TEAM: 'blue' }]));
  });

  it('removes an optional value on save, unless that is undone', async () => {
    live.docs.connectionState = 'connected';
    saved = { ...saved, authValueFlags: { KEY: true, TEAM: true }, authValues: { TEAM: 'red' } };
    open();
    expect(screen.queryByRole('button', { name: 'Remove API key' })).not.toBeInTheDocument();
    await userEvent.click(await button('Remove Team'));
    await userEvent.click(await button('Undo removing Team'));
    expect(await screen.findByDisplayValue('red')).toBeInTheDocument();
    expect(await button('Reconnect')).toBeInTheDocument();

    await userEvent.click(await button('Remove Team'));
    await userEvent.click(await button('Save'));
    await waitFor(() => expect(changes()).toEqual([{ TEAM: null }]));
  });

  it('names what Disconnect removes and asks first', async () => {
    live.docs.connectionState = 'connected';
    saved = { ...saved, authValueFlags: { KEY: true } };
    open();
    expect(await screen.findByText(/Saved\. Type a new value/)).toBeInTheDocument();
    await userEvent.type(await screen.findByRole('textbox', { name: /^Team/ }), 'draft');
    await userEvent.click(await button('Disconnect'));
    const dialog = await screen.findByRole('alertdialog', { name: 'Disconnect Team Docs?' });
    expect(dialog).toHaveTextContent('Your saved values are removed.');
    expect(mockSave).not.toHaveBeenCalled();

    mockSave.mockRejectedValueOnce(new Error('offline'));
    await userEvent.click(screen.getAllByRole('button', { name: 'Disconnect' }).pop()!);
    expect(await screen.findByText(/Couldn't disconnect/)).toBeInTheDocument();
    expect(screen.getByDisplayValue('draft')).toBeInTheDocument();
    await userEvent.click(await button('Disconnect'));
    await userEvent.click(screen.getAllByRole('button', { name: 'Disconnect' }).pop()!);
    expect(await button('Connect')).toBeEnabled();
    expect(screen.queryByText(/Saved\. Type a new value/)).not.toBeInTheDocument();
    expect(mockSave).toHaveBeenCalledWith({
      auth: {},
      action: 'uninstall',
      pluginKey: `${Constants.mcp_prefix}docs`,
    });
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
  });

  it('offers the sign-in as a real link', async () => {
    const url = 'https://auth.example.test/authorize';
    mockConnect.mockResolvedValueOnce({
      success: true,
      message: '',
      serverName: 'other',
      oauthRequired: true,
      oauthUrl: url,
    });
    open('other');
    await userEvent.click(await button('Connect'));

    const link = await screen.findByRole('link', { name: 'Sign in' });
    expect(link).toHaveAttribute('href', url);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for sign-in');
    mockCancel.mockImplementationOnce((_name, { onSuccess }) => onSuccess());
    await userEvent.click(await button('Cancel'));
    expect(await screen.findByText(/Sign-in cancelled/)).toBeInTheDocument();
    expect(await button('Connect')).toBeEnabled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('offers a retry, and no way to overwrite, when the saved values cannot be read', async () => {
    jest.mocked(dataService.getMCPAuthValues).mockRejectedValueOnce(new Error('500'));
    open();
    const retry = await button('Retry');
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();

    await userEvent.click(retry);
    expect(await screen.findByLabelText('API key')).toBeInTheDocument();
    expect(await button('Connect')).toBeEnabled();
  });

  it('only saves for a server that connects when it is used', async () => {
    live.docs = {
      ...live.docs,
      requestScoped: true,
      configurationState: 'configured',
      authorizationState: 'not_required',
    };
    saved = { ...saved, authValueFlags: { KEY: true } };
    open();
    expect(await button('Save')).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Connects when used');
    await userEvent.type(await screen.findByLabelText('API key'), '   ');
    expect(await button('Save')).toBeDisabled();
    await userEvent.clear(await screen.findByLabelText('API key'));

    await userEvent.type(await screen.findByLabelText('API key'), 'secret-2');
    await userEvent.click(await button('Save'));
    await waitFor(() => expect(changes()).toEqual([{ KEY: 'secret-2' }]));
  });

  it('keeps a late failure out of the dialog of another server', async () => {
    const pending = deferred<MCPReinitializeResponse>();
    saved = { ...saved, authValueFlags: { KEY: true } };
    mockConnect.mockReturnValueOnce(pending.promise);
    const { show } = open();
    await userEvent.click(await button('Connect'));
    show('other');
    await act(async () => pending.resolve({ success: false, message: '', serverName: 'docs' }));

    expect(await button('Connect')).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith({
      status: 'error',
      message: "Couldn't connect. Try again.",
    });
  });
});
