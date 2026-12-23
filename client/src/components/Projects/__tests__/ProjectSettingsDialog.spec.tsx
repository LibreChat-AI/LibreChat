import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import { Button, ToastContext } from '@librechat/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TChatProject } from 'librechat-data-provider';
import ProjectSettingsDialog from '../ProjectSettingsDialog';

const project: TChatProject = {
  _id: 'proj-1',
  name: 'Q4 launch plan',
  description: 'Launch assets',
  conversationCount: 14,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

function renderDialog(
  overrides: {
    maxDescriptionLength?: number;
    project?: TChatProject;
    onOpenChange?: jest.Mock;
  } = {},
) {
  const showToast = jest.fn();
  const onOpenChange = overrides.onOpenChange ?? jest.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  jest.spyOn(request, 'get').mockResolvedValue({
    projects:
      overrides.maxDescriptionLength !== undefined
        ? { maxDescriptionLength: overrides.maxDescriptionLength }
        : {},
  });

  render(
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <ToastContext.Provider value={{ showToast }}>
          <MemoryRouter initialEntries={['/workspace/projects/proj-1']}>
            <ProjectSettingsDialog
              open={true}
              onOpenChange={onOpenChange}
              project={overrides.project ?? project}
            />
          </MemoryRouter>
        </ToastContext.Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return { onOpenChange, showToast };
}

describe('ProjectSettingsDialog', () => {
  afterEach(() => jest.restoreAllMocks());

  it('saves renamed project details and closes on success', async () => {
    const patchSpy = jest
      .spyOn(request, 'patch')
      .mockResolvedValue({ ...project, name: 'Q1 launch plan' });
    const { onOpenChange } = renderDialog();

    const dialog = screen.getByRole('dialog', { name: 'Project settings' });
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'Q1 launch plan' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith('/api/projects/proj-1', {
        name: 'Q1 launch plan',
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('allows renaming when the untouched stored description exceeds a lowered maxDescriptionLength', async () => {
    const patchSpy = jest
      .spyOn(request, 'patch')
      .mockResolvedValue({ ...project, name: 'Shortened title' });
    const { onOpenChange } = renderDialog({
      maxDescriptionLength: 10,
      project: { ...project, description: 'A stored description longer than ten characters' },
    });

    const dialog = screen.getByRole('dialog', { name: 'Project settings' });
    await waitFor(() =>
      expect(within(dialog).getByLabelText('Description')).toHaveValue(
        'A stored description longer than ten characters',
      ),
    );
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'Shortened title' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith('/api/projects/proj-1', { name: 'Shortened title' }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('hides the description field when maxDescriptionLength is 0 and still saves renames', async () => {
    const patchSpy = jest
      .spyOn(request, 'patch')
      .mockResolvedValue({ ...project, name: 'Renamed' });
    const { onOpenChange } = renderDialog({ maxDescriptionLength: 0 });

    const dialog = screen.getByRole('dialog', { name: 'Project settings' });
    await waitFor(() =>
      expect(within(dialog).queryByRole('textbox', { name: 'Description' })).toBeNull(),
    );
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Renamed' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith('/api/projects/proj-1', { name: 'Renamed' }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('opens the nested delete confirmation and closes settings after deletion', async () => {
    const deleteSpy = jest.spyOn(request, 'delete').mockResolvedValue({ deletedCount: 1 });
    const { onOpenChange } = renderDialog();

    const dialog = screen.getByRole('dialog', { name: 'Project settings' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete project' }));

    const alertDialog = await screen.findByRole('alertdialog');
    expect(alertDialog).toHaveTextContent('Delete "Q4 launch plan"?');
    expect(alertDialog).toHaveTextContent('Its 14 chats stay in your chat list.');

    fireEvent.click(within(alertDialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('/api/projects/proj-1'));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('preserves unsaved edits across background project refetches while open and resets after closing', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    jest.spyOn(request, 'get').mockResolvedValue({ projects: {} });

    const renderWith = (open: boolean, currentProject: TChatProject) => (
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <ToastContext.Provider value={{ showToast: jest.fn() }}>
            <MemoryRouter initialEntries={['/workspace/projects/proj-1']}>
              <ProjectSettingsDialog
                open={open}
                onOpenChange={jest.fn()}
                project={currentProject}
              />
            </MemoryRouter>
          </ToastContext.Provider>
        </QueryClientProvider>
      </RecoilRoot>
    );

    const { rerender } = render(renderWith(true, project));
    const dialog = screen.getByRole('dialog', { name: 'Project settings' });
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'Unsaved local draft' },
    });

    // Background refetch updates saved name and description while dialog stays open.
    const refreshed: TChatProject = {
      ...project,
      name: 'Renamed elsewhere',
      description: 'Updated elsewhere',
    };
    rerender(renderWith(true, refreshed));

    expect(within(dialog).getByLabelText('Name')).toHaveValue('Unsaved local draft');
    expect(within(dialog).getByLabelText('Description')).toHaveValue('Updated elsewhere');

    // Closing and reopening loads the latest server values.
    rerender(renderWith(false, refreshed));
    rerender(renderWith(true, refreshed));
    const reopened = screen.getByRole('dialog', { name: 'Project settings' });
    expect(within(reopened).getByLabelText('Name')).toHaveValue('Renamed elsewhere');
  });

  it('restores focus to triggerRef after saving and falls back to fallbackTriggerRef when trigger unmounts', async () => {
    const patchSpy = jest
      .spyOn(request, 'patch')
      .mockResolvedValue({ ...project, description: 'New description' });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    jest.spyOn(request, 'get').mockResolvedValue({ projects: {} });

    function Harness() {
      const [open, setOpen] = React.useState(false);
      const [current, setCurrent] = React.useState<TChatProject>({
        ...project,
        description: '',
      });
      const gearRef = React.useRef<HTMLButtonElement>(null);
      const addDescRef = React.useRef<HTMLButtonElement>(null);
      const triggerRef = React.useRef<HTMLButtonElement | null>(null);

      return (
        <RecoilRoot>
          <QueryClientProvider client={queryClient}>
            <ToastContext.Provider value={{ showToast: jest.fn() }}>
              <MemoryRouter initialEntries={['/workspace/projects/proj-1']}>
                <Button
                  ref={gearRef}
                  type="button"
                  onClick={() => {
                    triggerRef.current = gearRef.current;
                    setOpen(true);
                  }}
                >
                  {'Settings gear'}
                </Button>
                {!current.description && (
                  <Button
                    ref={addDescRef}
                    type="button"
                    onClick={() => {
                      triggerRef.current = addDescRef.current;
                      setOpen(true);
                    }}
                  >
                    {'Add description'}
                  </Button>
                )}
                <ProjectSettingsDialog
                  open={open}
                  onOpenChange={(nextOpen) => {
                    if (!nextOpen && patchSpy.mock.calls.length > 0) {
                      setCurrent((prev) => ({ ...prev, description: 'New description' }));
                    }
                    setOpen(nextOpen);
                  }}
                  project={current}
                  triggerRef={triggerRef}
                  fallbackTriggerRef={gearRef}
                />
              </MemoryRouter>
            </ToastContext.Provider>
          </QueryClientProvider>
        </RecoilRoot>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Add description' }));
    const dialog = screen.getByRole('dialog', { name: 'Project settings' });
    fireEvent.change(within(dialog).getByLabelText('Description'), {
      target: { value: 'New description' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Settings gear' })).toHaveFocus(),
    );
  });
});
