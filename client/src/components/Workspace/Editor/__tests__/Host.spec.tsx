import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import EditorHost from '../Host';

const mockUseHasAccess = jest.fn((..._args: unknown[]) => true);

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: (...args: unknown[]) => mockUseHasAccess(...args),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  PermissionTypes: { SKILLS: 'skills', PROMPTS: 'prompts' },
  Permissions: { USE: 'use', CREATE: 'create' },
}));

jest.mock('~/components/Skills/dialogs/SkillDialog', () => ({
  __esModule: true,
  default: ({
    skillId,
    onClose,
    onOpen,
  }: {
    skillId: string;
    onClose: () => void;
    onOpen: (id: string) => void;
  }) => (
    <div role="dialog" aria-label={`skill ${skillId}`}>
      <button type="button" aria-label="close" onClick={onClose} />
      <button type="button" aria-label="created" onClick={() => onOpen('made')} />
    </div>
  ),
}));
jest.mock('~/components/Prompts/dialogs/PromptDialog', () => ({
  __esModule: true,
  default: ({
    promptId,
    onClose,
    onCreated,
  }: {
    promptId?: string;
    onClose: () => void;
    onCreated?: (id: string) => void;
  }) => (
    <div role="dialog" aria-label={`prompt ${promptId ?? 'new'}`}>
      <button type="button" aria-label="close" onClick={onClose} />
      <button type="button" aria-label="created" onClick={() => onCreated?.('made')} />
    </div>
  ),
}));

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}

function mount(path: string) {
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <>
            <EditorHost />
            <Where />
          </>
        ),
      },
    ],
    { initialEntries: [path] },
  );
  return render(
    <RecoilRoot>
      <RouterProvider router={router} />
    </RecoilRoot>,
  );
}

describe('EditorHost', () => {
  beforeEach(() => {
    mockUseHasAccess.mockReset();
    mockUseHasAccess.mockReturnValue(true);
  });

  it('opens a skill from the URL', async () => {
    mount('/c/abc?skill=s1&file=a.md');
    expect(await screen.findByRole('dialog', { name: 'skill s1' })).toBeInTheDocument();
  });

  it('opens a prompt from the URL', async () => {
    mount('/c/new?promptId=p1');
    expect(await screen.findByRole('dialog', { name: 'prompt p1' })).toBeInTheDocument();
  });

  it('renders nothing without a param', () => {
    mount('/c/new');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not open for someone without access', () => {
    mockUseHasAccess.mockReturnValue(false);
    mount('/c/new?skill=s1');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not open a new skill for someone who cannot create', () => {
    mockUseHasAccess.mockImplementation((...args: unknown[]) => {
      const [options] = args as [{ permission: string }];
      return options.permission !== 'create';
    });
    mount('/c/new?skill=new');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes and clears the dialog params, keeping the route', async () => {
    mount('/c/abc?skill=s1&file=a.md');
    fireEvent.click(await screen.findByRole('button', { name: 'close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/c\/abc$/);
  });

  it('switches to the skill that was just created and drops its file', async () => {
    mount('/c/abc?skill=new');
    fireEvent.click(await screen.findByRole('button', { name: 'created' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/c/abc?skill=made');
  });

  it('opens the prompt dialog in its new mode for ?promptId=new', async () => {
    mount('/c/new?promptId=new');
    expect(await screen.findByRole('dialog', { name: 'prompt new' })).toBeInTheDocument();
  });

  it('does not open a new prompt for someone who cannot create', () => {
    mockUseHasAccess.mockImplementation((...args: unknown[]) => {
      const [options] = args as [{ permission: string }];
      return options.permission !== 'create';
    });
    mount('/c/new?promptId=new');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens the prompt that was just created in place of the new one', async () => {
    mount('/c/abc?promptId=new');
    fireEvent.click(await screen.findByRole('button', { name: 'created' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/c/abc?promptId=made');
  });
});
