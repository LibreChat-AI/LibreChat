import { createRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { mainTextareaId } from '~/common';
import SkipLink from '../SkipLink';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

function mount(path: string, { composer }: { composer: boolean }) {
  const paneRef = createRef<HTMLDivElement>();
  render(
    <MemoryRouter initialEntries={[path]}>
      <SkipLink paneRef={paneRef} />
      <button type="button">{'sidebar'}</button>
      <div ref={paneRef} tabIndex={-1} data-testid="pane">
        {composer && <textarea id={mainTextareaId} />}
      </div>
    </MemoryRouter>,
  );
}

describe('SkipLink', () => {
  it.each([
    { path: '/c/new', composer: true, name: 'com_nav_skip_to_composer', target: 'textbox' },
    { path: '/c/read-only', composer: false, name: 'com_nav_skip_to_composer', target: 'pane' },
    { path: '/marketplace', composer: false, name: 'com_nav_skip_to_content', target: 'pane' },
  ])('is the first stop on $path and moves focus to the $target', async (row) => {
    mount(row.path, row);
    await userEvent.tab();
    expect(screen.getByRole('link', { name: row.name })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(
      row.target === 'pane' ? screen.getByTestId('pane') : screen.getByRole('textbox'),
    ).toHaveFocus();
  });
});
