import React from 'react';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom';
import { stage } from '~/components/Events/pending';
import EventsConnect from '../EventsConnect';

const mockToast = jest.fn();
const mockAuth = { isAuthenticated: true, isAuthReady: true };

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useAuthContext: () => mockAuth,
  useClockFormat: () => true,
}));
jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSetupAccess: jest.fn(),
    getAgentEventSetupConnections: jest.fn(),
    getAgentEventDeadLetters: jest.fn(),
    getAgentEventSources: jest.fn(),
    bindAgentEventConnection: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const STATE = 'aaa.bbb.ccc';
const CODE = 'code-that-must-not-leak';
const CONNECTION = {
  id: 'conn_1',
  provider: 'github',
  installation: '4400',
  account: { id: 'acct-1', name: 'acme' },
  status: 'active',
  createdBy: 'user-1',
} as const;
const CALLBACK = `/events/connect/github?code=${CODE}&installation_id=4400&setup_action=install&state=${STATE}`;

/** Where sign-in would be: it shows the whole address it was handed. */
function Login() {
  const location = useLocation();
  return <p data-testid="login">{`${location.pathname}${location.search}${location.hash}`}</p>;
}

function Destination() {
  const location = useLocation();
  return <p data-testid="destination">{`${location.pathname}${location.search}`}</p>;
}

function renderAt(path: string, { basename = '/', staged = false } = {}) {
  window.history.replaceState(null, '', path);
  if (staged) stage('github');
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  return render(
    <QueryClientProvider client={client}>
      <BrowserRouter basename={basename}>
        <Routes>
          <Route path="events/connect/:provider?" element={<EventsConnect />} />
          <Route path="workspace/automations/activity" element={<Destination />} />
          <Route path="login" element={<Login />} />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  window.sessionStorage.clear();
  mockAuth.isAuthenticated = true;
  mockAuth.isAuthReady = true;
  service.getAgentEventSetupAccess.mockResolvedValue({ read: true, manage: true });
  service.getAgentEventDeadLetters.mockResolvedValue({
    letters: [],
    total: 0,
    limit: 10,
    offset: 0,
  });
  service.getAgentEventSetupConnections.mockResolvedValue({
    connections: [],
    ingress: 'https://chat.example.com/api/agents/events/in/github',
    configured: true,
  });
  service.bindAgentEventConnection.mockResolvedValue(CONNECTION);
  service.getAgentEventSources.mockResolvedValue({ sources: [], configured: true });
});

describe('EventsConnect', () => {
  it('shows a terminal notice and does not attempt binding when clustered events are unsupported', async () => {
    service.getAgentEventSetupAccess.mockRejectedValue({
      isAxiosError: true,
      response: { status: 501, data: { code: 'AGENT_EVENTS_NOT_SUPPORTED' } },
    });
    renderAt(CALLBACK);

    expect(await screen.findByText('com_ui_automations_unavailable_clustered')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
  });
  it('takes the callback off the address before anything is asked, then connects', async () => {
    let seen = '';
    service.getAgentEventSetupAccess.mockImplementation(async () => {
      seen = window.location.href;
      return { read: true, manage: true };
    });
    const first = renderAt(CALLBACK);

    expect(window.location.search).toBe('');
    expect(await screen.findByTestId('destination')).toHaveTextContent(
      '/workspace/automations/activity?tab=connections&provider=github',
    );
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_events_connect_done:acme', status: 'success' }),
    );
    expect(seen).toBe(`${window.location.origin}/events/connect/github`);
    expect(window.location.href).not.toContain(CODE);
    expect(service.bindAgentEventConnection).toHaveBeenCalledWith({
      installation: '4400',
      state: STATE,
      code: CODE,
    });
    expect(service.getAgentEventSetupConnections).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('events_connect_pending')).toBeNull();
    expect(window.history.state.usr).toBeNull();
    first.unmount();

    renderAt(window.location.pathname + window.location.search);
    expect(await screen.findByTestId('destination')).toBeInTheDocument();
    expect(service.bindAgentEventConnection).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledTimes(1);
  });

  it('returns to the Connections tab under the app basename', async () => {
    renderAt(`/chat${CALLBACK}#secret-fragment`, { basename: '/chat', staged: true });

    expect(window.location.href).toBe(`${window.location.origin}/chat/events/connect/github`);
    expect(await screen.findByTestId('destination')).toBeInTheDocument();
    expect(window.location.pathname + window.location.search).toBe(
      '/chat/workspace/automations/activity?tab=connections&provider=github',
    );
    expect(service.bindAgentEventConnection).toHaveBeenCalledTimes(1);
  });

  it('returns a suspended installation with a warning, not an active confirmation', async () => {
    service.bindAgentEventConnection.mockResolvedValue({ ...CONNECTION, status: 'suspended' });
    renderAt(CALLBACK);

    expect(await screen.findByTestId('destination')).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'com_ui_events_connect_done_suspended:acme,com_ui_events_provider_github',
        status: 'warning',
      }),
    );
  });

  it("takes Linear's callback off the address and connects the workspace its code names", async () => {
    renderAt(`/events/connect/linear?code=${CODE}&state=${STATE}`);

    expect(window.location.search).toBe('');
    expect(await screen.findByTestId('destination')).toHaveTextContent(
      '/workspace/automations/activity?tab=connections&provider=linear',
    );
    expect(screen.queryByText('com_ui_events_connect_unknown')).toBeNull();
    expect(service.bindAgentEventConnection).toHaveBeenCalledWith({
      provider: 'linear',
      state: STATE,
      code: CODE,
    });
  });

  it('sends a signed-out arrival to sign-in with the bare path, and connects on the way back', async () => {
    mockAuth.isAuthenticated = false;
    const first = renderAt(CALLBACK);

    const login = await screen.findByTestId('login');
    expect(login).toHaveTextContent('/login?redirect_to=%2Fevents%2Fconnect%2Fgithub');
    expect(login.textContent).not.toContain(CODE);
    expect(login.textContent).not.toContain(STATE);
    expect(window.location.href).not.toContain(CODE);
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
    first.unmount();

    // Signed in, and returned to the path sign-in was handed.
    mockAuth.isAuthenticated = true;
    renderAt('/events/connect/github');

    expect(await screen.findByTestId('destination')).toHaveTextContent(
      '/workspace/automations/activity?tab=connections&provider=github',
    );
    expect(service.bindAgentEventConnection).toHaveBeenCalledWith({
      installation: '4400',
      state: STATE,
      code: CODE,
    });
  });

  it('waits for sign-in to be known before it asks or posts anything', async () => {
    mockAuth.isAuthReady = false;
    renderAt(CALLBACK);

    expect(await screen.findByRole('status')).toHaveTextContent('com_ui_loading');
    expect(service.getAgentEventSetupAccess).not.toHaveBeenCalled();
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
  });

  it.each(['/events/connect', '/events/connect/github', '/events/connect/linear'])(
    'preserves direct setup at %s when there is no callback',
    async (path) => {
      renderAt(path);

      expect(
        await screen.findByRole('button', { name: 'com_ui_events_connect_github' }),
      ).toBeEnabled();
      expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
    },
  );

  it('connects nothing for a visitor with no events grant, and says who to ask', async () => {
    service.getAgentEventSetupAccess.mockResolvedValue({ read: false, manage: false });
    renderAt(CALLBACK);

    expect(await screen.findByText('com_ui_events_connect_error_forbidden')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_ui_events_connect_github' }),
    ).not.toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalled();
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
    expect(service.getAgentEventSetupConnections).not.toHaveBeenCalled();
  });

  it('reads nothing from the address of a provider it does not know, and still clears it', async () => {
    renderAt(`/events/connect/elsewhere?code=${CODE}&state=${STATE}`);

    expect(await screen.findByText('com_ui_events_connect_unknown')).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
    expect(window.sessionStorage.length).toBe(0);
  });

  it('shows a failed grant read with a retry', async () => {
    service.getAgentEventSetupAccess.mockRejectedValueOnce(new Error('down'));
    renderAt('/events/connect');

    expect(await screen.findByText('com_ui_events_connections_error')).toBeInTheDocument();
    screen.getByRole('button', { name: 'com_ui_retry' }).click();

    expect(
      await screen.findByRole('button', { name: 'com_ui_events_connect_github' }),
    ).toBeInTheDocument();
  });
});
