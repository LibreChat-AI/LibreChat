import { useEffect, useState } from 'react';
import { act, render, screen } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider, useNavigate } from 'react-router-dom';
import Home from '../Home';

/** Like the auth context: signs in and leaves for the page at the same time. */
function SignIn({ target }: { target?: string }) {
  const navigate = useNavigate();
  const [isSignedIn, setSignedIn] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSignedIn(true);
      if (target) {
        navigate(target, { replace: true });
      }
    });
    return () => clearTimeout(timer);
  }, [navigate, target]);
  return isSignedIn ? <Outlet /> : null;
}

/** `open` ends the loading of the artifact page. */
function setUp(target?: string) {
  let open = () => {};
  const loaded = new Promise<void>((resolve) => {
    open = resolve;
  });
  const router = createMemoryRouter([
    {
      path: '/',
      element: <SignIn target={target} />,
      children: [
        { index: true, element: <Home /> },
        { path: 'c/new', element: <p data-testid="new-chat" /> },
        {
          path: 'a/:artifactId',
          lazy: () => loaded.then(() => ({ Component: () => <p data-testid="artifact" /> })),
        },
      ],
    },
  ]);
  render(<RouterProvider router={router} useTransitions={false} />);
  return { router, open };
}

it('leads to a new chat', async () => {
  const { router } = setUp();
  expect(await screen.findByTestId('new-chat')).toBeInTheDocument();
  expect(router.state.location.pathname).toBe('/c/new');
});

it('leaves the person on the way to the page that they signed in for', async () => {
  const { router, open } = setUp('/a/1?v=2');
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(router.state.navigation.location?.pathname).toBe('/a/1');
  await act(async () => open());
  expect(await screen.findByTestId('artifact')).toBeInTheDocument();
  expect(router.state.location).toMatchObject({ pathname: '/a/1', search: '?v=2' });
});
