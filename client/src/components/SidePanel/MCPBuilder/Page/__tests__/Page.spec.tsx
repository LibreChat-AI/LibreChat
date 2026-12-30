import { useAtomValue } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { MCPServerDefinition } from '~/hooks';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import MCPServerDialog from '../../MCPServerDialog';
import MCPServerPage from '../Page';

const mockCreate = jest.fn();
const mockUpdate = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('~/components/Marketplace/Publish', () => ({
  usePublishEntry: () => ({ item: null, dialog: null }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useHasAccess: () => true,
  useShareScopes: () => ({ types: [], everyone: false, canShare: false }),
  useResourcePermissions: () => ({ hasPermission: () => false }),
  useLocalizedConfig: () => (_value: unknown, fallback: string) => fallback,
  useCopyToClipboard: () => () => true,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: undefined }),
}));

jest.mock('~/data-provider/MCP', () => ({
  useCreateMCPServerMutation: () => ({ mutateAsync: mockCreate }),
  useUpdateMCPServerMutation: () => ({ mutateAsync: mockUpdate }),
  useDeleteMCPServerMutation: () => ({ mutateAsync: jest.fn() }),
}));

jest.mock('../../MCPServerDialog/hooks/useMCPShare', () => ({ useMCPShare: () => false }));
jest.mock('~/components/Sharing', () => ({ GenericGrantAccessDialog: () => null }));
jest.mock('~/components/SidePanel/Agents/MCPIcon', () => ({
  __esModule: true,
  default: () => <div data-testid="icon" />,
}));

const server = {
  serverName: 'docs',
  dbId: 'db1',
  effectivePermissions: 15,
  config: { title: 'Docs', type: 'streamable-http', url: 'https://docs.example.com' },
} as unknown as MCPServerDefinition;

const renderPage = (props: Partial<Parameters<typeof MCPServerPage>[0]> = {}) => {
  const onLeave = jest.fn();
  render(
    <MemoryRouter>
      <MCPServerPage
        serverName={null}
        servers={[server]}
        isLoading={false}
        onLeave={onLeave}
        {...props}
      />
    </MemoryRouter>,
  );
  return onLeave;
};

describe('MCPServerPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('shows the sections of a new server and no delete', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: 'com_ui_details' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'com_ui_mcp_connection' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'com_ui_authentication' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'com_ui_mcp_trust' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /com_ui_delete_mcp_server_name/ })).toBeNull();
  });

  it('keeps Create off while fields are empty, and names them when saved by shortcut', async () => {
    renderPage();
    expect(screen.getAllByRole('button', { name: 'com_ui_create' })[0]).toBeDisabled();
    await userEvent.keyboard('{Control>}s{/Control}');
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.length).toBeGreaterThan(0);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('normalizes the host even when the query contains another URL', async () => {
    mockCreate.mockResolvedValue({ serverName: 'docs' });
    renderPage();
    const url = 'docs.example.com/mcp?next=https://other.example';
    await userEvent.type(screen.getByLabelText(/com_ui_mcp_url/), url);
    await userEvent.click(screen.getByRole('checkbox', { name: /com_ui_trust_app/ }));
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_create' })[0]);
    await waitFor(() => expect(mockCreate.mock.calls[0]?.[0].config.url).toBe('https://' + url));
  });

  it('keeps dynamic registration when editing a description and requires an ID for a secret', async () => {
    const oauth = { scope: 'read', grant_types_supported: ['authorization_code'] };
    mockUpdate.mockResolvedValueOnce({ serverName: 'docs' });
    renderPage({
      serverName: 'docs',
      servers: [{ ...server, config: { ...server.config, oauth } }],
    });
    await userEvent.type(screen.getByLabelText(/com_ui_description/), 'Reference');
    const secret = screen.getByLabelText(/com_ui_client_secret/);
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    await userEvent.type(secret, 'example');
    await userEvent.click(save);
    expect(await screen.findByText('com_ui_field_required')).toBeInTheDocument();
    await userEvent.clear(secret);
    await userEvent.click(save);
    await waitFor(() => expect(mockUpdate.mock.calls[0]?.[0].data.config.oauth).toEqual(oauth));
  });

  it('keeps a configured public client when the ID input is cleared', async () => {
    const oauth = { client_id: 'docs-client' };
    mockUpdate.mockResolvedValueOnce({ serverName: 'docs' });
    renderPage({
      serverName: 'docs',
      servers: [{ ...server, config: { ...server.config, oauth } }],
    });
    await userEvent.clear(screen.getByLabelText(/com_ui_client_id/));
    await userEvent.type(screen.getByLabelText(/com_ui_description/), 'Reference');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockUpdate.mock.calls[0]?.[0].data.config.oauth).toEqual(oauth));
  });

  it('keeps the original address byte for byte when editing only a description', async () => {
    const url = 'https://docs.example.com/mcp ';
    mockUpdate.mockResolvedValueOnce({ serverName: 'docs' });
    renderPage({
      serverName: 'docs',
      servers: [{ ...server, config: { ...server.config, url } } as MCPServerDefinition],
    });
    await userEvent.type(screen.getByLabelText(/com_ui_description/), 'Reference');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockUpdate.mock.calls[0]?.[0].data.config.url).toBe(url));
  });

  it('loads a stored server into the form and offers delete', () => {
    renderPage({ serverName: 'docs' });
    expect(screen.getByLabelText(/com_ui_mcp_url/)).toHaveValue('https://docs.example.com');
    expect(
      screen.getByRole('button', { name: /com_ui_delete_mcp_server_name:Docs/ }),
    ).toBeVisible();
  });

  it('edits a stored server named new rather than opening an empty form', () => {
    renderPage({
      serverName: 'new',
      servers: [{ ...server, serverName: 'new' } as MCPServerDefinition],
    });
    expect(screen.getByLabelText(/com_ui_mcp_url/)).toHaveValue('https://docs.example.com');
    expect(screen.getByRole('button', { name: /com_ui_delete_mcp_server_name/ })).toBeVisible();
  });

  it('says so when the server is not there', () => {
    renderPage({ serverName: 'gone' });
    expect(screen.getByText('com_ui_mcp_server_not_found_description')).toBeInTheDocument();
  });

  it('goes where a save-and-leave asked once a new server is created', async () => {
    mockCreate.mockResolvedValue({ serverName: 'docs' });
    let guard: ((go: () => void) => void) | null = null;
    function ReadGuard() {
      guard = useAtomValue(leaveGuardAtom);
      return null;
    }
    const onLeave = jest.fn();
    render(
      <MemoryRouter>
        <MCPServerPage serverName={null} servers={[server]} isLoading={false} onLeave={onLeave} />
        <ReadGuard />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText(/com_ui_mcp_url/), 'https://docs.example.com');
    await userEvent.click(screen.getByRole('checkbox', { name: /com_ui_trust_app/ }));
    const go = jest.fn();
    act(() => guard?.(go));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }),
    );
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1));
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('goes where a save-and-leave asked once the redirect dialog of a new OAuth server closes', async () => {
    mockCreate.mockResolvedValue({ serverName: 'docs' });
    let guard: ((go: () => void) => void) | null = null;
    function ReadGuard() {
      guard = useAtomValue(leaveGuardAtom);
      return null;
    }
    const onLeave = jest.fn();
    render(
      <MemoryRouter>
        <MCPServerPage serverName={null} servers={[server]} isLoading={false} onLeave={onLeave} />
        <ReadGuard />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText(/com_ui_mcp_url/), 'https://docs.example.com');
    await userEvent.click(screen.getByRole('checkbox', { name: /com_ui_trust_app/ }));
    await userEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    await userEvent.type(screen.getByLabelText(/com_ui_client_id/), 'client');
    const go = jest.fn();
    act(() => guard?.(go));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_done' }));
    expect(go).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('locks the fields while a new server is being created', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mockCreate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const onLeave = renderPage();
    const url = screen.getByLabelText(/com_ui_mcp_url/);
    await userEvent.type(url, 'https://docs.example.com');
    await userEvent.click(screen.getByRole('checkbox', { name: /com_ui_trust_app/ }));
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_create' })[0]);
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(url).toBeDisabled();
    expect(screen.getByLabelText(/com_ui_description/)).toBeDisabled();
    await act(async () => {
      finish({ serverName: 'docs' });
    });
    await waitFor(() => expect(onLeave).toHaveBeenCalled());
  });

  it('keeps an edit unsaved when a second submit is refused during a pending save', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mockUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const onLeave = renderPage({ serverName: 'docs' });
    const description = screen.getByLabelText(/com_ui_description/);
    await userEvent.type(description, 'first');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    await userEvent.type(description, 'second');
    await userEvent.keyboard('{Control>}s{/Control}');
    fireEvent.submit(screen.getByRole('form', { name: 'com_ui_edit_mcp_server' }));
    await act(async () => {
      finish({ serverName: 'docs' });
    });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(description).toHaveValue('firstsecond');
    expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeEnabled();
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('sends one create when the save shortcut is pressed again while it is pending', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mockCreate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderPage();
    await userEvent.type(screen.getByLabelText(/com_ui_mcp_url/), 'https://docs.example.com');
    await userEvent.click(screen.getByRole('checkbox', { name: /com_ui_trust_app/ }));
    await userEvent.keyboard('{Control>}s{/Control}');
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    await userEvent.keyboard('{Control>}s{/Control}');
    await userEvent.keyboard('{Control>}s{/Control}');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ serverName: 'docs' });
    });
  });

  it('does not leave on a later plain save after a save-and-leave failed', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('boom'));
    mockUpdate.mockResolvedValueOnce({ serverName: 'docs' });
    const onLeave = renderPage({ serverName: 'docs' });
    const description = screen.getByLabelText(/com_ui_description/);
    await userEvent.type(description, 'first');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_back' }));
    await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    await userEvent.type(description, 'second');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(description).toHaveValue('firstsecond'));
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('does not leave on a later plain save after a save-and-leave was rejected', async () => {
    mockUpdate.mockResolvedValue({ serverName: 'docs' });
    const onLeave = renderPage({ serverName: 'docs' });
    const url = screen.getByLabelText(/com_ui_mcp_url/);
    await userEvent.clear(url);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_back' }));
    await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    await screen.findAllByRole('alert');
    expect(mockUpdate).not.toHaveBeenCalled();
    await userEvent.type(url, 'https://docs.example.com/v2');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(onLeave).not.toHaveBeenCalled();
  });

  describe('an edit made while a save is pending', () => {
    const pendingSave = () => {
      let finish: (value: unknown) => void = () => undefined;
      mockUpdate.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      return () => finish({ serverName: 'docs' });
    };

    it('stays in the form, still marked unsaved', async () => {
      const finish = pendingSave();
      renderPage({ serverName: 'docs' });
      const description = screen.getByLabelText(/com_ui_description/);
      await userEvent.type(description, 'first');
      await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
      await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
      await userEvent.type(description, 'second');
      await act(async () => {
        finish();
      });
      expect(description).toHaveValue('firstsecond');
      expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeEnabled();
    });

    it('keeps an authentication change made while the save runs unsaved', async () => {
      const finish = pendingSave();
      renderPage({ serverName: 'docs' });
      await userEvent.type(screen.getByLabelText(/com_ui_description/), 'first');
      await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
      await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
      await userEvent.click(screen.getByRole('radio', { name: 'com_ui_api_key' }));
      await act(async () => {
        finish();
      });
      expect(screen.getByRole('radio', { name: 'com_ui_api_key' })).toBeChecked();
      expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeEnabled();
    });

    it('keeps the page open after save-and-leave', async () => {
      const finish = pendingSave();
      const onLeave = renderPage({ serverName: 'docs' });
      const description = screen.getByLabelText(/com_ui_description/);
      await userEvent.type(description, 'first');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_back' }));
      await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
      await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
      await userEvent.type(description, 'second');
      await act(async () => {
        finish();
      });
      expect(onLeave).not.toHaveBeenCalled();
      expect(description).toHaveValue('firstsecond');
    });

    it('leaves after save-and-leave when nothing changed during the save', async () => {
      const finish = pendingSave();
      const onLeave = renderPage({ serverName: 'docs' });
      await userEvent.type(screen.getByLabelText(/com_ui_description/), 'first');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_back' }));
      await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
      await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
      await act(async () => {
        finish();
      });
      await waitFor(() => expect(onLeave).toHaveBeenCalled());
    });
  });
});

describe('MCPServerDialog', () => {
  const dialog = (description: string, open = true, serverName = server.serverName) => (
    <MemoryRouter>
      <MCPServerDialog
        open={open}
        onOpenChange={jest.fn()}
        server={
          {
            ...server,
            serverName,
            config: { ...server.config, description },
          } as MCPServerDefinition
        }
      />
    </MemoryRouter>
  );

  it('keeps unsaved edits while the server list reloads, and drops them once reopened', async () => {
    const url = () => screen.getByLabelText(/com_ui_mcp_url/);
    const trust = () => screen.getByRole('checkbox', { name: /com_ui_trust_app/ });
    const { rerender } = render(dialog('stored'));
    await userEvent.clear(url());
    await userEvent.type(url(), 'https://new.example.com');
    await userEvent.click(trust());
    /* Picked from a segmented control, which registers no input with the form. */
    const sse = () => screen.getByRole('radio', { name: 'com_ui_mcp_type_sse' });
    const apiKey = () => screen.getByRole('radio', { name: 'com_ui_api_key' });
    await userEvent.click(sse());
    await userEvent.click(apiKey());

    /* Twice: the first reload must leave the edits marked as unsaved for the second. */
    rerender(dialog('first reload'));
    rerender(dialog('second reload'));

    expect(url()).toHaveValue('https://new.example.com');
    expect(trust()).not.toBeChecked();
    expect(sse()).toBeChecked();
    expect(apiKey()).toBeChecked();
    expect(screen.getByLabelText('com_ui_description')).toHaveValue('second reload');

    /* Another server's dialog starts from that server, whatever was typed for the last one. */
    rerender(dialog('other', true, 'another'));
    expect(url()).toHaveValue('https://docs.example.com');
    await userEvent.type(url(), '/typed');

    rerender(dialog('second reload', false));
    rerender(dialog('second reload'));
    expect(url()).toHaveValue('https://docs.example.com');
    expect(trust()).toBeChecked();
    expect(sse()).not.toBeChecked();
  });
});
