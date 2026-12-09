/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Outlet, RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TRefreshTokenResponse, TUser } from 'librechat-data-provider';
import type { RouteObject } from 'react-router-dom';
import { clearPostLoginRedirect, persistRedirectToSession } from '~/utils';
import { AuthContextProvider, useAuthContext } from '~/hooks/AuthContext';
import landingRoute from '../Landing';

type RefreshCallbacks = { onSuccess: (data: TRefreshTokenResponse | undefined) => void };

let mockRefreshCallbacks: RefreshCallbacks | undefined;

jest.mock('~/data-provider', () => ({
  useLoginUserMutation: jest.fn(() => ({ mutate: jest.fn() })),
  useLogoutUserMutation: jest.fn(() => ({ mutate: jest.fn() })),
  useRefreshTokenMutation: jest.fn(() => ({
    mutate: (_: undefined, callbacks: RefreshCallbacks) => {
      mockRefreshCallbacks = callbacks;
    },
  })),
  useGetUserQuery: jest.fn(() => ({ data: undefined, isError: false, error: null })),
  useGetRole: jest.fn(() => ({ data: null })),
  endPullRequestSession: jest.fn(),
  clearTitleGenerationState: jest.fn(),
  setPullRequestSessionOwner: jest.fn(),
  useListRoles: jest.fn(() => ({ data: undefined })),
}));

const user = { id: 'user-1', email: 'user@example.com' } as TUser;

const Page = ({ name }: { name: string }) => <div data-testid="page">{name}</div>;

const AuthLayout = () => (
  <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
    <Outlet />
  </AuthContextProvider>
);

/** The app's `Root` renders nothing until the session is authenticated. */
const Root = () => {
  const { isAuthenticated } = useAuthContext();
  return isAuthenticated ? <Outlet /> : null;
};

const lazyPage = (name: string) => () =>
  new Promise<Pick<RouteObject, 'Component'>>((resolve) =>
    setTimeout(() => resolve({ Component: () => <Page name={name} /> }), 20),
  );

const routes: RouteObject[] = [
  {
    element: <AuthLayout />,
    children: [
      { path: '/login', element: <Page name="login" /> },
      {
        path: '/',
        element: <Root />,
        children: [
          landingRoute,
          { path: 'c/:conversationId?', element: <Page name="chat" /> },
          { path: 'workspace/projects', lazy: lazyPage('projects') },
          { path: 'skills', element: <Page name="skills" /> },
        ],
      },
    ],
  },
];

type RenderOptions = { basename?: string; previous?: string[] };

function renderAt(path: string, { basename, previous = [] }: RenderOptions = {}) {
  const queryClient = new QueryClient();
  const entries = [...previous, path].map((entry) => (basename ? `${basename}${entry}` : entry));
  const router = createMemoryRouter(routes, { initialEntries: entries, basename });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <RouterProvider router={router} useTransitions={false} />
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { router, ...view };
}

async function signIn() {
  await waitFor(() => expect(mockRefreshCallbacks).toBeDefined());
  act(() => {
    mockRefreshCallbacks?.onSuccess({ token: 'token', user });
  });
}

describe('landing route', () => {
  beforeEach(() => {
    mockRefreshCallbacks = undefined;
    clearPostLoginRedirect();
  });

  afterEach(() => {
    clearPostLoginRedirect();
  });

  it.each([
    ['a lazy route', '/workspace/projects', 'projects'],
    ['an eager route (regression guard)', '/skills', 'skills'],
  ])('opens the stored sign-in destination at %s after landing on /', async (_, target, name) => {
    persistRedirectToSession(target);
    const { router, getByTestId } = renderAt('/');

    await signIn();

    await waitFor(() => expect(getByTestId('page')).toHaveTextContent(name));
    expect(router.state.navigation.state).toBe('idle');
    expect(router.state.location.pathname).toBe(target);
  });

  it('opens a new chat after landing on / without a stored destination', async () => {
    const { router, findByTestId } = renderAt('/');

    await signIn();

    expect(await findByTestId('page')).toHaveTextContent('chat');
    expect(router.state.location.pathname).toBe('/c/new');
  });

  it('replaces / in history, so Back leaves the redirect instead of looping through it', async () => {
    const { router, findByTestId } = renderAt('/', { previous: ['/skills'] });

    await signIn();

    expect(await findByTestId('page')).toHaveTextContent('chat');
    expect(router.state.location.pathname).toBe('/c/new');

    await act(() => router.navigate(-1));

    expect(await findByTestId('page')).toHaveTextContent('skills');
    expect(router.state.location.pathname).toBe('/skills');
  });

  it('keeps the basename when landing on / under a subdirectory', async () => {
    persistRedirectToSession('/skills');
    const { router, findByTestId } = renderAt('/', { basename: '/chat' });

    await signIn();

    expect(await findByTestId('page')).toHaveTextContent('skills');
    expect(router.state.location.pathname).toBe('/chat/skills');
  });

  it('leaves the login route alone', async () => {
    const { router, findByTestId } = renderAt('/login');

    expect(await findByTestId('page')).toHaveTextContent('login');
    expect(router.state.location.pathname).toBe('/login');
  });
});
