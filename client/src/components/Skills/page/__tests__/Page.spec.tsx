import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { TSkill } from 'librechat-data-provider';
import SkillPage from '../Page';

const mockUpdate = jest.fn();
const mockCreate = jest.fn();
let mockCreating = false;
let mockSkillError = false;
let mockSkill: TSkill | undefined;
let mockCanEdit = true;
const mockSkillOpened = jest.fn();

const skill = {
  _id: 'abc',
  name: 'release-notes',
  description: 'Drafts release notes.',
  body: '# Notes',
  author: 'u1',
  authorName: 'Dev',
  version: 3,
  source: 'inline',
  fileCount: 0,
  createdAt: '2026-11-02T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
} as TSkill;

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useHasAccess: () => true,
  useShareScopes: () => ({ canShare: true }),
  useClockFormat: () => false,
  useSkillPermissions: () => ({
    isLoading: false,
    canEdit: mockCanEdit,
    canShare: true,
    canDelete: true,
  }),
}));

jest.mock('~/hooks/Skills/useSkillOpened', () => ({
  useSkillOpened: (...args: unknown[]) => mockSkillOpened(...args),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: undefined }),
  useGetSkillQuery: () => ({
    data: mockSkill,
    isLoading: false,
    isError: mockSkillError,
    isSuccess: !mockSkillError && mockSkill != null,
    refetch: jest.fn(),
  }),
  useCreateSkillMutation: () => ({
    mutate: mockCreate,
    isLoading: mockCreating,
    isError: false,
    reset: jest.fn(),
  }),
  useUpdateSkillMutation: () => ({
    mutate: mockUpdate,
    isLoading: false,
    isError: false,
    reset: jest.fn(),
  }),
}));

jest.mock('../Settings', () => ({
  __esModule: true,
  default: () => <div data-testid="settings" />,
}));
jest.mock('../Files', () => ({ __esModule: true, default: () => <div data-testid="files" /> }));
jest.mock('../Details', () => ({ __esModule: true, default: () => <div data-testid="details" /> }));
jest.mock('../History', () => ({ __esModule: true, default: () => null }));
jest.mock('../Menu', () => ({ __esModule: true, default: () => <div data-testid="menu" /> }));
jest.mock('../File', () => ({ __esModule: true, default: () => <div data-testid="file" /> }));
jest.mock('../Preview', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/Skills/display/SkillMarkdownRenderer', () => ({
  __esModule: true,
  default: () => null,
}));

function mount(skillId: string, onLeave = jest.fn(), path = '/skills/x') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <SkillPage skillId={skillId} onLeave={onLeave} onOpen={jest.fn()} />
    </MemoryRouter>,
  );
  return onLeave;
}

describe('SkillPage', () => {
  beforeEach(() => {
    mockUpdate.mockClear();
    mockCreate.mockClear();
    mockSkill = skill;
    mockCanEdit = true;
    mockCreating = false;
    mockSkillError = false;
    mockSkillOpened.mockClear();
  });

  it('reports a loaded stored skill as opened, and a new one as not loaded', () => {
    mount('abc');
    expect(mockSkillOpened).toHaveBeenLastCalledWith('abc', skill, true);
    mockSkill = undefined;
    mount('new');
    expect(mockSkillOpened).toHaveBeenLastCalledWith('new', undefined, false);
  });

  it('keeps the editor and its edits when a refresh fails over a loaded skill', async () => {
    const page = () => (
      <MemoryRouter initialEntries={['/skills/x']}>
        <SkillPage skillId="abc" onLeave={jest.fn()} onOpen={jest.fn()} />
      </MemoryRouter>
    );
    const view = render(page());
    const description = screen.getByLabelText(/com_ui_description/);
    await userEvent.type(description, ' More.');
    mockSkillError = true;
    view.rerender(page());
    expect(screen.queryByText('com_ui_skill_not_found')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/com_ui_description/)).toHaveValue('Drafts release notes. More.');
  });

  it('locks the fields while a new skill is being created', () => {
    mockSkill = undefined;
    mockCreating = true;
    mount('new');
    expect(screen.getByLabelText(/com_ui_name/)).toHaveAttribute('readonly');
    expect(screen.getByLabelText(/com_ui_description/)).toHaveAttribute('readonly');
  });

  it('is one editable form for a stored skill, with Save and the side sections', () => {
    mount('abc');
    expect(screen.getByLabelText(/com_ui_name/)).toHaveValue('release-notes');
    expect(screen.getByLabelText(/com_ui_description/)).toHaveValue('Drafts release notes.');
    expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeDisabled();
    for (const id of ['settings', 'details', 'menu']) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
    /* Beside the sidebar its own tree lists the files, so the page leaves that section out. */
    expect(screen.queryByTestId('files')).not.toBeInTheDocument();
  });

  it('is the same page, read only and without Save, for someone who cannot edit', () => {
    mockCanEdit = false;
    mount('abc');
    expect(screen.getByLabelText(/com_ui_name/)).toHaveAttribute('readonly');
    expect(screen.getByLabelText(/com_ui_description/)).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'com_ui_save' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('com_agents_editor_view_only');
  });

  it('is read only for an externally managed skill even when the user can edit', () => {
    mockSkill = { ...skill, source: 'github' };
    mount('abc');
    expect(screen.getByLabelText(/com_ui_name/)).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'com_ui_save' })).not.toBeInTheDocument();
  });

  it('creates from an empty page and shows required-field errors on the label line', async () => {
    mockSkill = undefined;
    mount('new');
    expect(screen.queryByTestId('files')).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_create' })[0]);
    const name = screen.getByLabelText(/com_ui_name/);
    const labelLine = name.parentElement?.firstElementChild as HTMLElement;
    expect(within(labelLine).getByRole('alert')).toHaveTextContent('com_ui_skill_name_required');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAttribute('aria-describedby', 'skill-name-error');
    expect(screen.getByLabelText(/com_ui_description/)).toHaveAttribute('aria-invalid', 'true');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('rejects a name that is not kebab-case with the message on the label line', async () => {
    mockSkill = undefined;
    mount('new');
    await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Not Valid');
    expect(await screen.findByText('com_ui_skill_name_invalid')).toHaveAttribute('role', 'alert');
  });

  it('saves only what changed, on the button and on Ctrl+S', async () => {
    mount('abc');
    await userEvent.type(screen.getByLabelText(/com_ui_description/), ' More.');
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    expect(save).toBeEnabled();
    await userEvent.click(save);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0]).toEqual({
      id: 'abc',
      expectedVersion: 3,
      payload: {
        name: 'release-notes',
        description: 'Drafts release notes. More.',
      },
    });
    await userEvent.keyboard('{Control>}s{/Control}');
    expect(mockUpdate).toHaveBeenCalledTimes(2);
  });

  it('asks before leaving with unsaved edits, and leaves at once without them', async () => {
    const onLeave = mount('abc');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_skill_back' }));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('keeps unsaved edits behind the leave dialog', async () => {
    const onLeave = mount('abc');
    await userEvent.type(screen.getByLabelText(/com_ui_name/), '-x');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_skill_back' }));
    expect(onLeave).not.toHaveBeenCalled();
    expect(screen.getByText('com_ui_skill_leave_desc')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_discard' }));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('shows an open file in the instructions place', () => {
    mount('abc', jest.fn(), '/skills/abc?file=references%2Fa.md');
    expect(screen.getByTestId('file')).toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_skill_instructions')).not.toBeInTheDocument();
  });
});
