/**
 * @jest-environment jsdom
 */
import { useEffect } from 'react';
import { ErrorTypes } from 'librechat-data-provider';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { render, screen, fireEvent } from '@testing-library/react';
import type { SubmitComposer } from '../../../react/steer/restore';
import type { ChatContract } from '../../../react/chat/contract';
import type { HeldRetry } from '../../../core/turns/refused';
import type { PluginRefusal } from '../../../core/errors';
import { ComposerRestoreProvider, useComposerRestoreHost } from '../../../react/steer/restore';
import { createChatContract } from '../../../__fixtures__/chat';
import { getReasoningStateKey } from '../../../react/composer';
import { ChatContext } from '../../../react/chat/context';
import { initEnglish } from '../../../__fixtures__/i18n';
import { readPluginRefusal } from '../../../core/errors';
import { heldSendFamily } from '../../../react/held';
import HeldSend from '../HeldSend';

beforeAll(initEnglish);

const CHAT = 'convo-1';
const refused: PluginRefusal = {
  plugin: 'Release guard',
  failed: false,
  reason: 'Name a target version.',
  canSend: false,
};
const failed: PluginRefusal = { plugin: 'Release guard', failed: true, canSend: true };

function Publish({ submit }: { submit: SubmitComposer }) {
  const host = useComposerRestoreHost();
  useEffect(() => {
    host.publishSubmit(submit);
    return () => host.publishSubmit(null);
  }, [host, submit]);
  return null;
}

function show(
  refusal: PluginRefusal,
  retry: HeldRetry = { kind: 'send' },
  { conversationId = CHAT, ...chat }: Partial<ChatContract> & { conversationId?: string } = {},
) {
  const submit = jest.fn(() => true);
  const store = createStore();
  store.set(heldSendFamily(getReasoningStateKey(CHAT, 0)), { refusal, retry });
  const view = render(
    <JotaiProvider store={store}>
      <ChatContext.Provider value={createChatContract(chat)}>
        <ComposerRestoreProvider>
          <Publish submit={submit} />
          <HeldSend conversationId={conversationId} />
        </ComposerRestoreProvider>
      </ChatContext.Provider>
    </JotaiProvider>,
  );
  return { ...view, submit };
}

describe('HeldSend', () => {
  it('names the plugin, its reason and where the text went', () => {
    show(refused);
    const card = screen.getByRole('alert', {
      name: 'Release guard did not let this message through',
    });
    expect(card).toHaveTextContent('Name a target version.');
    expect(card).toHaveTextContent('Your text is back in the box below.');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('sends the text in the box again, with or without the failed check', () => {
    const { submit } = show(failed);
    expect(screen.getByRole('alert')).toHaveTextContent('The check did not work');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(submit).toHaveBeenLastCalledWith({ sendUnchecked: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    expect(submit).toHaveBeenLastCalledWith({ sendUnchecked: true });
  });

  it('says that the check was too slow', () => {
    show({ ...failed, slow: true });
    expect(screen.getByRole('alert')).toHaveTextContent('It took too long to answer');
  });

  it('offers only another try where the check cannot be skipped', () => {
    show({ ...failed, canSend: false });
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Send anyway' })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent("This check can't be skipped.");
  });

  it('asks for the same answer again', () => {
    const regenerate = jest.fn();
    const target = { messageId: 'answer', parentMessageId: 'question' };
    const { submit } = show(failed, { kind: 'regenerate', target }, { regenerate });
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    expect(regenerate).toHaveBeenCalledWith(target, { addedConvo: undefined, sendUnchecked: true });
    expect(submit).not.toHaveBeenCalled();
  });

  it('asks for the same area of a picture again', () => {
    const ask = jest.fn();
    const imageEdit = { fileId: 'picture', shapes: [] } as never;
    const draft = { text: 'Make it blue', files: [] };
    const { submit } = show(
      failed,
      { kind: 'area', draft, imageEdit, parentMessageId: 'answer' },
      { ask },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    expect(ask).toHaveBeenCalledWith(
      { text: 'Make it blue', parentMessageId: 'answer' },
      expect.objectContaining({ overrideImageEdit: imageEdit, sendUnchecked: true }),
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it('says what was asked for an area, which is not in the box', () => {
    const imageEdit = { fileId: 'picture', shapes: [] } as never;
    show(refused, { kind: 'area', draft: { text: 'Make it blue' }, imageEdit });
    const card = screen.getByRole('alert');
    expect(card).toHaveTextContent('You asked: “Make it blue”.');
    expect(card).not.toHaveTextContent('back in the box');
  });

  it('says that the earlier answer stays', () => {
    const target = { messageId: 'answer', parentMessageId: 'question' };
    show(refused, { kind: 'regenerate', target });
    expect(screen.getByRole('alert')).toHaveTextContent('The earlier answer stays.');
  });

  it('waits while an answer is running', () => {
    show(failed, undefined, { isSubmitting: true });
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled();
    }
  });

  it('leaves an edited message to its own editor', () => {
    show(failed, { kind: 'edit', messageId: 'm1', draft: { text: 'Hello' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stays in the chat it belongs to', () => {
    show(failed, undefined, { conversationId: 'convo-2' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('readPluginRefusal', () => {
  const { PLUGIN_REFUSED, PLUGIN_CHECK_FAILED } = ErrorTypes;

  it('reads a refusal, which nobody can skip', () => {
    expect(
      readPluginRefusal({ code: PLUGIN_REFUSED, plugin: 'A', reason: 'No.', canSend: true }),
    ).toEqual({ plugin: 'A', failed: false, reason: 'No.', canSend: false });
  });

  it('reads a failed check', () => {
    expect(
      readPluginRefusal({ code: PLUGIN_CHECK_FAILED, plugin: 'A', canSend: true, slow: true }),
    ).toEqual({ plugin: 'A', failed: true, canSend: true, slow: true });
  });

  it.each([null, 'text', {}, { code: 'other', plugin: 'A' }, { code: PLUGIN_REFUSED }])(
    'leaves any other answer alone: %j',
    (data) => {
      expect(readPluginRefusal(data)).toBeNull();
    },
  );
});
