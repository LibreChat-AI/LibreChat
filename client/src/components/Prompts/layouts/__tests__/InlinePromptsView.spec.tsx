import React from 'react';
import { Permissions } from 'librechat-data-provider';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import InlinePromptsView from '../InlinePromptsView';

const mockUseHasAccess = jest.fn();
let mockRoles: Record<string, unknown> | undefined;
const mockRefetch = jest.fn();
let mockRoleQuery: { isError: boolean; isFetching: boolean; error?: unknown; refetch: jest.Mock };

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  Spinner: () => <div data-testid="spinner" />,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: (...args: unknown[]) => mockUseHasAccess(...args),
  useAuthContext: () => ({ user: { id: 'user-1', role: 'USER' }, roles: mockRoles }),
}));

jest.mock('~/data-provider', () => ({
  useGetRole: () => mockRoleQuery,
}));

function NewChat() {
  const location = useLocation();
  return <div data-testid="new-chat">{location.search}</div>;
}

function renderAt(path: string, workspace = false) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/prompts/new" element={<InlinePromptsView workspace={workspace} />} />
        <Route path="/prompts/:promptId" element={<InlinePromptsView workspace={workspace} />} />
        <Route path="/c/new" element={<NewChat />} />
        <Route path="/workspace/prompts" element={<NewChat />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('InlinePromptsView', () => {
  beforeEach(() => {
    mockUseHasAccess.mockReset();
    mockRoles = undefined;
    mockRefetch.mockReset();
    mockRoleQuery = { isError: false, isFetching: false, refetch: mockRefetch };
  });

  it('offers Retry when the role request fails', () => {
    mockUseHasAccess.mockReturnValue(false);
    mockRoleQuery = { isError: true, isFetching: false, refetch: mockRefetch };

    renderAt('/prompts/group-1');

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_prompt_permissions_load_error');
    expect(screen.queryByTestId('new-chat')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('omits Retry when the role request is refused with 403', () => {
    mockUseHasAccess.mockReturnValue(false);
    mockRoleQuery = {
      isError: true,
      isFetching: false,
      error: { status: 403 },
      refetch: mockRefetch,
    };

    renderAt('/prompts/group-1');

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_prompt_permissions_load_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('redirects to chat when the role no longer exists', () => {
    mockUseHasAccess.mockReturnValue(false);
    mockRoleQuery = {
      isError: true,
      isFetching: false,
      error: { status: 404 },
      refetch: mockRefetch,
    };

    renderAt('/prompts/group-1');

    expect(screen.getByTestId('new-chat')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('waits for roles on a fresh load instead of redirecting to chat', () => {
    mockUseHasAccess.mockReturnValue(false);

    renderAt('/prompts/group-1');

    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    expect(screen.queryByTestId('new-chat')).not.toBeInTheDocument();
  });

  it('opens the prompt dialog over a new chat once roles load with access', () => {
    mockRoles = { USER: {} };
    mockUseHasAccess.mockReturnValue(true);

    renderAt('/prompts/group-1');

    expect(screen.getByTestId('new-chat')).toHaveTextContent('?promptId=group-1');
  });

  it('redirects to chat once roles load without access', () => {
    mockRoles = { USER: {} };
    mockUseHasAccess.mockReturnValue(false);

    renderAt('/prompts/group-1');

    expect(screen.getByTestId('new-chat')).toBeInTheDocument();
  });

  it('hands the link to the workspace section when the host says pages are on', () => {
    mockUseHasAccess.mockReturnValue(true);
    mockRoles = { USER: {} };
    renderAt('/prompts/group-1', true);
    expect(screen.getByTestId('new-chat')).toHaveTextContent('prompt=group-1');
  });

  describe('/prompts/new', () => {
    const allow = (create: boolean) =>
      mockUseHasAccess.mockImplementation((options: { permission: string }) =>
        options.permission === Permissions.CREATE ? create : true,
      );

    it('opens the new prompt dialog over a new chat for someone who can create', () => {
      mockRoles = { USER: {} };
      allow(true);
      renderAt('/prompts/new');
      expect(screen.getByTestId('new-chat')).toHaveTextContent('?promptId=new');
    });

    it('opens the new prompt page in the workspace section', () => {
      mockRoles = { USER: {} };
      allow(true);
      renderAt('/prompts/new', true);
      expect(screen.getByTestId('new-chat')).toHaveTextContent('prompt=new');
    });

    it('sends someone who cannot create back to the list', () => {
      mockRoles = { USER: {} };
      allow(false);
      renderAt('/prompts/new', true);
      expect(screen.getByTestId('new-chat').textContent).toBe('');
    });
  });
});
