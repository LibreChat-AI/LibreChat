import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TChatProject } from 'librechat-data-provider';
import ProjectDeleteDialog from '../ProjectDeleteDialog';

const mockDeleteProject = jest.fn();
const mockShowToast = jest.fn();
const mockNavigate = jest.fn();

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    deleteProject: (...args: unknown[]) => mockDeleteProject(...args),
  },
}));

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilCallback: () => jest.fn(),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const project: TChatProject = {
  _id: 'proj-1',
  name: 'Alpha Project',
  description: 'Test project',
  conversationCount: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

function renderDialog(initialPath = '/projects') {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const onOpenChange = jest.fn();
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <ProjectDeleteDialog open={true} onOpenChange={onOpenChange} project={project} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...utils, onOpenChange };
}

describe('ProjectDeleteDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps reserved label, busy semantics, and dialog lock while pending, then recovers on error and succeeds on retry', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    mockDeleteProject
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { onOpenChange } = renderDialog('/projects/proj-1');
    const confirm = screen.getByRole('button', { name: 'com_ui_delete' });
    const cancel = screen.getByRole('button', { name: 'com_ui_cancel' });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(screen.getByText('com_ui_delete')).toHaveClass('opacity-0');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Pressing Escape or clicking again while pending does not close or double-submit.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(mockDeleteProject).toHaveBeenCalledTimes(1);

    // Failure keeps the dialog open, surfaces an error toast, re-enables controls, and restores focus.
    rejectFirst(new Error('network failure'));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'com_ui_project_delete_error' }),
      ),
    );
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).not.toHaveAttribute('aria-busy');
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();
    expect(onOpenChange).not.toHaveBeenCalled();

    // Retry succeeds, closes the dialog, and navigates away from the deleted project route.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(mockDeleteProject).toHaveBeenCalledTimes(2);
    resolveSecond({ deleted: true });

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mockNavigate).toHaveBeenCalledWith('/projects');
  });
});
