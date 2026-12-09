import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import CreatePromptButton from '../CreatePromptButton';

let mockCanCreate = true;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockCanCreate,
}));

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function mount(path: string, workspace: boolean) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={workspace}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <CreatePromptButton />
                <Where />
              </>
            }
          />
        </Routes>
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );
}

describe('CreatePromptButton', () => {
  beforeEach(() => {
    mockCanCreate = true;
  });

  it('opens the new prompt page in the workspace section', async () => {
    mount('/workspace/prompts', true);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_create_prompt' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/workspace/prompts?prompt=new');
  });

  it('opens the new prompt dialog beside the sidebar, keeping the route', async () => {
    mount('/c/new?projectId=p1', false);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_create_prompt' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/c/new?projectId=p1&promptId=new');
  });

  it('is absent without the create permission', () => {
    mockCanCreate = false;
    mount('/workspace/prompts', true);
    expect(screen.queryByRole('button', { name: 'com_ui_create_prompt' })).not.toBeInTheDocument();
  });
});
