import { createStore, Provider } from 'jotai';
import { fireEvent, render, screen } from '@testing-library/react';
import type { PlaygroundSession } from './state';
import { playgroundSession } from './state';
import Orphan from './Orphan';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
}));

const draft = { role: 'user' as const, text: 'Keep me' };

function open() {
  const store = createStore();
  store.set(playgroundSession, {
    conversationId: 'convo',
    editor: {
      id: 'gone',
      action: 'insert',
      original: draft,
      draft,
      requestId: 'r',
      revision: null,
    } as PlaygroundSession['editor'],
  });
  render(
    <Provider store={store}>
      <Orphan conversationId="convo" />
    </Provider>,
  );
  return store;
}

it('keeps the text of a draft whose conversation has no messages and explains why', () => {
  open();
  expect(screen.getByRole('textbox')).toHaveValue('Keep me');
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_playground_anchor_removed');
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_playground_no_messages');
});

it('lets the draft be dismissed without leaving playground blocked', () => {
  const store = open();
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(store.get(playgroundSession)).toEqual({ conversationId: 'convo' });
});
