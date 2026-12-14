import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ToastContext } from '@librechat/client';
import { request } from 'librechat-data-provider';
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
        description: 'Launch assets',
      }),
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
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    const alertDialog = await screen.findByRole('alertdialog');
    expect(alertDialog).toHaveTextContent('Delete "Q4 launch plan"?');
    expect(alertDialog).toHaveTextContent('Its 14 chats stay in your chat list.');

    fireEvent.click(within(alertDialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('/api/projects/proj-1'));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});
