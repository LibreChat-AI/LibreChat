/* eslint-disable i18next/no-literal-string */
import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { leaveGuardAtom } from '../guard';
import GuardedLink from '../GuardedLink';

function setup(guard: ((go: () => void) => void) | null) {
  const store = createStore();
  store.set(leaveGuardAtom, () => guard);
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={['/editor']}>
        <Routes>
          <Route path="/editor" element={<GuardedLink to="/elsewhere">Go</GuardedLink>} />
          <Route path="/elsewhere" element={<p>Elsewhere</p>} />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
}

describe('GuardedLink', () => {
  it('navigates at once when nothing is unsaved', async () => {
    setup(null);
    await userEvent.click(screen.getByRole('link', { name: 'Go' }));
    expect(screen.getByText('Elsewhere')).toBeInTheDocument();
  });

  it('hands the move to the registered guard and stays until it is made', async () => {
    let go: (() => void) | undefined;
    setup((next) => {
      go = next;
    });
    await userEvent.click(screen.getByRole('link', { name: 'Go' }));
    expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();
    expect(go).toBeDefined();
    go?.();
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument();
  });
});
