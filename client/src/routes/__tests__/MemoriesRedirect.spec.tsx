import { Provider, createStore } from 'jotai';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import MemoriesRedirect from '../MemoriesRedirect';

describe('MemoriesRedirect', () => {
  it('sends an old memories page link to a new chat with Settings open', () => {
    const store = createStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/workspace/memories']}>
          <Routes>
            <Route path="/workspace/memories" element={<MemoriesRedirect />} />
            <Route path="/c/new" element={<main aria-label="chat" />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    expect(screen.getByLabelText('chat')).toBeInTheDocument();
    expect(store.get(settingsOpenAtom)).toBe(true);
  });
});
