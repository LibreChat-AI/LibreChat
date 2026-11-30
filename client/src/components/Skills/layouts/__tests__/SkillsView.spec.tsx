import React from 'react';
import { Provider, createStore } from 'jotai';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import SkillsView from '../SkillsView';

const mockUseHasAccess = jest.fn((..._args: unknown[]) => true);

jest.mock('librechat-data-provider', () => ({
  PermissionTypes: { SKILLS: 'skills' },
  Permissions: { USE: 'use', CREATE: 'create' },
}));

jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: (...args: unknown[]) => mockUseHasAccess(...args),
  useAuthContext: () => ({
    user: { role: 'admin' },
    roles: { admin: {} },
  }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: undefined }),
}));

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}

function mount(path: string, route: string, presentation: 'workspace' | 'panel' = 'panel') {
  const store = createStore();
  store.set(sidebarPresentationAtom, presentation);
  const router = createMemoryRouter(
    [
      {
        path: route,
        element: (
          <>
            <SkillsView />
            <Where />
          </>
        ),
      },
      { path: '*', element: <Where /> },
    ],
    { initialEntries: [path] },
  );
  return render(
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>,
  );
}

describe('SkillsView', () => {
  beforeEach(() => {
    mockUseHasAccess.mockReset();
    mockUseHasAccess.mockReturnValue(true);
  });

  it('opens /skills/new in the editor dialog over a new chat', () => {
    mount('/skills/new', '/skills/new');
    expect(screen.getByTestId('where')).toHaveTextContent('/c/new?skill=new');
  });

  it('opens a skill, its file and the old edit link in the editor dialog', () => {
    mount('/skills/skill-id?file=a.md', '/skills/:skillId');
    expect(screen.getByTestId('where')).toHaveTextContent('/c/new?skill=skill-id&file=a.md');
    mount('/skills/other/edit', '/skills/:skillId/edit');
    expect(screen.getAllByTestId('where').at(-1)).toHaveTextContent('/c/new?skill=other');
  });

  it('sends a person without create access away from /skills/new', () => {
    mockUseHasAccess.mockImplementation(
      (args) => (args as { permission: string }).permission !== 'create',
    );
    mount('/skills/new', '/skills/new');
    expect(screen.getByTestId('where')).toHaveTextContent('/skills');
    expect(screen.getByTestId('where')).not.toHaveTextContent('skill=new');
  });

  it('hands an old link to the workspace section when the page presentation is on', () => {
    mount('/skills/skill-id?file=a.md', '/skills/:skillId', 'workspace');
    expect(screen.getByTestId('where')).toHaveTextContent('/workspace/skills');
  });

  it('sends /skills to a new chat, where the sidebar lists the skills', () => {
    mount('/skills', '/skills');
    expect(screen.getByTestId('where')).toHaveTextContent('/c/new');
  });
});
