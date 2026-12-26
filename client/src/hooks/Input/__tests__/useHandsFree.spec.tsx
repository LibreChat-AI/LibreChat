import { createStore, Provider } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { submissionByIndex, stopRequestedByConvoId } from '@librechat/chat/react';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import type { Dictation } from '../useDictation';
import useHandsFree from '../useHandsFree';

jest.mock('~/hooks/useKeyboardShortcuts', () => ({ anyModalOpen: () => mockModalOpen }));

let mockModalOpen = false;

const turn = (messageId: string) => ({ userMessage: { messageId } }) as unknown as TSubmission;
const replyTo = (parentMessageId: string, fields: Partial<TMessage> = {}) =>
  ({ messageId: `reply-${parentMessageId}`, parentMessageId, ...fields }) as TMessage;

function setup(conversationId = 'chat') {
  const jotai = createStore();
  const microphone = { on: 0 };
  /** As the dictation keeps it: only a take that was not sent yet can be dropped. */
  let take: 'none' | 'unsent' | 'sent' | 'dropped' = 'none';
  const abandon = () => {
    take = take === 'unsent' ? 'dropped' : take;
  };
  const initial = {
    enabled: true,
    answering: false,
    conversationId,
    draft: '',
    dictation: {
      active: false,
      unattended: false,
      transcribing: false,
      spokenTurns: 0,
      listen: () => {
        microphone.on += 1;
        take = 'unsent';
        return true;
      },
      hold: () => undefined,
      cancel: () => undefined,
      abandon,
      stopToComposer: () => undefined,
    } as unknown as Dictation,
  };
  let props = initial;
  const view = renderHook(
    (current: typeof initial) =>
      useHandsFree({ index: 0, ...current, getDraft: () => current.draft }),
    {
      initialProps: initial,
      wrapper: ({ children }) => <Provider store={jotai}>{children}</Provider>,
    },
  );
  const update = (next: Partial<typeof initial>) => {
    props = { ...props, ...next };
    view.rerender(props);
  };
  const submit = (messageId: string) => jotai.set(submissionByIndex(0), turn(messageId));
  return {
    jotai,
    update,
    end: () => view.result.current.end(),
    unmount: view.unmount,
    type: (messageId: string) => act(() => submit(messageId)),
    speak: (messageId: string) =>
      act(() => {
        take = 'sent';
        submit(messageId);
        update({
          dictation: { ...props.dictation, spokenTurns: props.dictation.spokenTurns + 1 },
        });
      }),
    heard: (message: TMessage) => act(() => view.result.current.resume(message)),
    take: () => take,
    /** A take that was not sent yet, recording or still being transcribed. */
    record: () => {
      take = 'unsent';
      update({ dictation: { ...props.dictation, abandon: () => abandon() } });
    },
    microphone: () => {
      act(() => jest.advanceTimersByTime(5000));
      return microphone.on;
    },
  };
}

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
};

describe('useHandsFree', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockModalOpen = false;
  });

  afterEach(() => {
    jest.useRealTimers();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('turns the microphone on once per reply to a spoken message, in a new chat too', () => {
    const chat = setup(Constants.NEW_CONVO);
    chat.speak('one');
    chat.update({ conversationId: 'chat' });
    act(() => chat.jotai.set(submissionByIndex(0), null));

    chat.heard(replyTo('one'));
    expect(chat.microphone()).toBe(1);

    chat.heard(replyTo('one'));
    expect(chat.microphone()).toBe(1);
  });

  it('keeps awaiting the reply when route adoption clears submission to an empty sentinel', () => {
    const chat = setup(Constants.NEW_CONVO);
    chat.speak('one');
    chat.update({ conversationId: 'chat' });
    act(() => chat.jotai.set(submissionByIndex(0), {} as TSubmission));

    chat.heard(replyTo('one'));
    expect(chat.microphone()).toBe(1);
  });

  it('stays off when a reply without a parent is heard and nothing was said', () => {
    const chat = setup();
    chat.heard({ messageId: 'imported' } as TMessage);
    expect(chat.microphone()).toBe(0);
  });

  type Chat = ReturnType<typeof setup>;
  it.each<[string, (chat: Chat) => void]>([
    ['a typed message', (chat) => chat.type('typed')],
    [
      'a stop',
      (chat) => {
        act(() => chat.jotai.set(stopRequestedByConvoId('chat'), { generationCreatedAt: 1 }));
      },
    ],
    [
      'Escape',
      () => {
        act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      },
    ],
    ['typing', (chat) => act(() => chat.end())],
    ['a question to answer', (chat) => chat.update({ answering: true })],
    [
      'another chat was opened',
      (chat) => {
        chat.update({ conversationId: 'other' });
        chat.update({ conversationId: 'chat' });
      },
    ],
    [
      'the switch was turned off',
      (chat) => {
        chat.update({ enabled: false });
        chat.update({ enabled: true });
      },
    ],
  ])('stays off when the reply is heard after %s', (_name, interrupt) => {
    const chat = setup();
    chat.speak('spoken');
    interrupt(chat);

    chat.heard(replyTo('spoken'));

    expect(chat.microphone()).toBe(0);
  });

  it.each<[string, (chat: Chat) => void]>([
    ['is hidden', () => setVisibility('hidden')],
    [
      'shows a dialog',
      () => {
        mockModalOpen = true;
      },
    ],
    ['holds a draft', (chat) => chat.update({ draft: 'half a thought' })],
    ['is left', (chat) => chat.unmount()],
  ])('stays off when the page %s as the reply ends', (_name, change) => {
    const chat = setup();
    chat.speak('spoken');
    chat.heard(replyTo('spoken'));
    change(chat);

    expect(chat.microphone()).toBe(0);
  });

  it('drops the take when Escape comes before the browser opened the microphone', () => {
    const chat = setup();
    chat.speak('spoken');
    chat.heard(replyTo('spoken'));
    expect(chat.microphone()).toBe(1);

    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));

    expect(chat.take()).toBe('dropped');
  });

  it.each([
    ['a chat', 'chat'],
    ['a new chat', Constants.NEW_CONVO as string],
  ])('drops a take that was not sent yet when %s is left for another', (_name, from) => {
    const chat = setup(from);
    chat.record();
    chat.update({ conversationId: 'other' });

    expect(chat.take()).toBe('dropped');
  });

  it.each<[string, (chat: Chat) => void]>([
    ['typing', (chat) => act(() => chat.end())],
    ['another turn', (chat) => chat.type('regenerated')],
  ])('drops a take that was not sent yet after %s', (_name, interrupt) => {
    const chat = setup();
    chat.record();
    interrupt(chat);

    expect(chat.take()).toBe('dropped');
  });

  it('keeps a take spoken while the reply to a typed message in a new chat is written', () => {
    const chat = setup(Constants.NEW_CONVO);
    chat.type('first');
    chat.record();
    chat.update({ conversationId: 'chat' });

    expect(chat.take()).toBe('unsent');
  });

  it.each([
    ['was stopped', { unfinished: true }],
    ['failed', { error: true }],
  ])('stays off after a reply that %s', (_name, fields) => {
    const chat = setup();
    chat.speak('spoken');

    chat.heard(replyTo('spoken', fields));

    expect(chat.microphone()).toBe(0);
  });

  it('waits for the reply to the last thing said, not one still playing under it', () => {
    const chat = setup();
    chat.speak('one');
    chat.speak('two');

    chat.heard(replyTo('one'));
    expect(chat.microphone()).toBe(0);

    chat.heard(replyTo('two'));
    expect(chat.microphone()).toBe(1);
  });
});
