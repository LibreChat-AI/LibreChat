import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { AxiosError, AxiosHeaders } from 'axios';
import { ToastContext } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, PrincipalType, QueryKeys } from 'librechat-data-provider';
import type { TChatProject, TChatProjectFile, TPrincipal } from 'librechat-data-provider';
import HandOverDialog from '../HandOverDialog';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getProjectFiles: jest.fn(), handOverProject: jest.fn() },
  };
});

const project: TChatProject = {
  _id: 'proj-1',
  name: 'Website relaunch',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};
const milo: TPrincipal = { type: PrincipalType.USER, id: 'milo', name: 'Milo Member' };
const file = (file_id: string, addedBy?: string): TChatProjectFile => ({
  file_id,
  filename: `${file_id}.txt`,
  type: 'text/plain',
  bytes: 1,
  availability: 'ready',
  ...(addedBy && { addedBy }),
});

const refusal = (status: number, code: string) =>
  new AxiosError('refused', undefined, undefined, undefined, {
    status,
    statusText: '',
    data: { code },
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

function setup(files: TChatProjectFile[] = []) {
  jest.mocked(dataService.getProjectFiles).mockResolvedValue(files);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData([QueryKeys.projectFiles, project._id], files);
  const spies = { onClose: jest.fn(), onDone: jest.fn(), showToast: jest.fn() };
  render(
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <ToastContext.Provider value={{ showToast: spies.showToast }}>
          <MemoryRouter>
            <HandOverDialog
              project={project}
              member={milo}
              onClose={spies.onClose}
              onDone={spies.onDone}
            />
          </MemoryRouter>
        </ToastContext.Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return spies;
}

const press = () => userEvent.click(screen.getByRole('button', { name: 'Make owner' }));

describe('HandOverDialog', () => {
  const handOver = jest.mocked(dataService.handOverProject);
  beforeEach(() => {
    handOver.mockResolvedValue({ projectId: project._id, owner: 'milo' });
  });

  it('keeps the old owner as an editor unless they choose otherwise', async () => {
    const { onDone, showToast } = setup();
    expect(screen.getByRole('radio', { name: /Stay as Editor/ })).toBeChecked();
    await press();
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(false));
    expect(handOver).toHaveBeenCalledWith({ projectId: 'proj-1', userId: 'milo', leave: false });
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Milo Member is now the owner' }),
    );
  });

  it('lets them leave', async () => {
    const { onDone } = setup();
    await userEvent.click(screen.getByRole('radio', { name: /Leave the project/ }));
    await press();
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
    expect(handOver).toHaveBeenCalledWith({ projectId: 'proj-1', userId: 'milo', leave: true });
  });

  it('names only their own files, and counts what does not fit', () => {
    const own = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => file(id));
    setup([file('of-eva', 'Eva Editor'), ...own]);
    expect(screen.getByText('a.txt')).toBeInTheDocument();
    expect(screen.getByText('e.txt')).toBeInTheDocument();
    expect(screen.queryByText('f.txt')).not.toBeInTheDocument();
    expect(screen.getByText('2 more')).toBeInTheDocument();
    expect(screen.queryByText('of-eva.txt')).not.toBeInTheDocument();
  });

  it('says nothing about files when none are theirs', () => {
    setup([file('of-eva', 'Eva Editor')]);
    expect(screen.queryByText(/These files are yours/)).not.toBeInTheDocument();
  });

  it.each([
    [409, 'limit', 'Milo Member already has as many projects as allowed.'],
    [409, 'no_projects', "Milo Member can't use projects."],
    [400, 'not_member', 'Milo Member is no longer a member of this project.'],
    [409, 'shared_around', /You also have access through a group or everyone/],
    [409, 'busy', 'The project was changed at the same time. Try again.'],
    [500, 'something', 'The project was not handed over. Try again.'],
  ])('explains a refusal (%s %s) and stays open', async (status, code, text) => {
    handOver.mockRejectedValue(refusal(status, code));
    const { onDone } = setup();
    await press();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Make owner' })).toBeEnabled();
  });
});
