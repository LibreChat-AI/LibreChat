import { useForm } from 'react-hook-form';
import { Provider, createStore } from 'jotai';
import { act, render } from '@testing-library/react';
import { pendingQuotesByConvoId, pendingRepliesByConvoId } from '@librechat/chat/react';
import type { ChatFormValues, ExtendedFile } from '~/common';
import { filesChangedAtom, lossesAtom } from '../state';
import { ChatFormProvider } from '~/Providers';
import UpdateComposer from '../Composer';

const file = { file_id: 'file-1', progress: 1 } as ExtendedFile;

describe('UpdateComposer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function setup({
    files = new Map<string, ExtendedFile>(),
    offered = true,
    reachable = true,
  } = {}) {
    const atoms = createStore();
    atoms.set(filesChangedAtom, offered);
    const isStored = jest.fn(() => ({ text: false, files: false }));
    const form = { write: (_text: string) => {} };
    function Host() {
      const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });
      form.write = (text) => methods.setValue('text', text);
      return (
        <ChatFormProvider {...methods}>
          <UpdateComposer
            conversationId="convo"
            reachable={reachable}
            files={files}
            isStored={isStored}
          />
        </ChatFormProvider>
      );
    }
    const view = render(
      <Provider store={atoms}>
        <Host />
      </Provider>,
    );
    const write = async (text: string) => {
      act(() => form.write(text));
      await act(async () => void (await jest.advanceTimersByTimeAsync(100)));
    };
    return { atoms, isStored, view, write, losses: () => atoms.get(lossesAtom) };
  }

  it('reports words that are not stored, until they are gone or the composer is', async () => {
    const { losses, write, isStored, view } = setup();
    expect(losses().text).toBe(false);
    await write('words');
    expect(isStored).toHaveBeenLastCalledWith('words', new Map());
    expect(losses().text).toBe(true);
    await write('');
    expect(losses().text).toBe(false);
    await write('more');
    view.unmount();
    expect(losses().text).toBe(false);
  });

  it('reports nothing for words and files that come back', async () => {
    const { losses, write, isStored } = setup({ files: new Map([['file-1', file]]) });
    expect(losses().files).toBe(true);
    isStored.mockReturnValue({ text: true, files: true });
    await write('words');
    expect(losses()).toEqual({ text: false, files: false, quotes: false });
  });

  it('reports stored words of a chat nobody can open again', async () => {
    const { losses, write, isStored } = setup({ reachable: false });
    isStored.mockReturnValue({ text: true, files: true });
    await write('words');
    expect(losses().text).toBe(true);
  });

  it('reports quotes, and a reply written to one as words', () => {
    const { atoms, losses } = setup();
    act(() => atoms.set(pendingQuotesByConvoId('convo'), ['a passage']));
    expect(losses()).toEqual({ text: false, files: false, quotes: true });
    act(() => atoms.set(pendingRepliesByConvoId('convo'), [{ quote: 'a passage', reply: 'yes' }]));
    expect(losses().text).toBe(true);
  });

  it('looks at nothing while there is no update to offer', async () => {
    const { isStored, write } = setup({ offered: false });
    await write('words');
    expect(isStored).not.toHaveBeenCalled();
  });
});
