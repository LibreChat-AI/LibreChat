import { fireEvent, render, screen } from '@testing-library/react';
import { PermissionBits } from 'librechat-data-provider';
import type { TChatProject } from 'librechat-data-provider';
import ProjectActions from '../ProjectActions';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useProjectPermissions: jest.requireActual('~/hooks/Projects/useProjectPermissions').default,
}));

const project = (overrides: Partial<TChatProject> = {}): TChatProject =>
  ({
    _id: 'project-1',
    name: 'Alpha',
    conversationCount: 0,
    ...overrides,
  }) as TChatProject;

const renderActions = (value: TChatProject) =>
  render(<ProjectActions project={value} onEdit={jest.fn()} onDelete={jest.fn()} />);

const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'com_ui_more_options' }));

describe('ProjectActions', () => {
  it('offers the owner both edit and delete', () => {
    renderActions(project());
    openMenu();

    expect(screen.getByRole('menuitem', { name: 'com_ui_edit_project' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'com_ui_delete' })).toBeInTheDocument();
  });

  it('offers an editor of a shared project edit, but never delete', () => {
    renderActions(
      project({ isShared: true, permissions: PermissionBits.VIEW | PermissionBits.EDIT }),
    );
    openMenu();

    expect(screen.getByRole('menuitem', { name: 'com_ui_edit_project' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'com_ui_delete' })).not.toBeInTheDocument();
  });

  it('renders no menu at all for a viewer of a shared project', () => {
    renderActions(project({ isShared: true, permissions: PermissionBits.VIEW }));

    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).not.toBeInTheDocument();
  });
});
