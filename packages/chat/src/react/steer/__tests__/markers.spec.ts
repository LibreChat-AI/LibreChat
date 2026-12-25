import { createStore } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import type { DetachedRun } from '../../../core';
import {
  settledQueuedTurnReceiptsByConvoId,
  settleDetachedRun,
  adoptFirstQueue,
  detachFirstQueue,
  settleFirstQueue,
  queuedMessagesByConvoId,
  parkDetachedRunEnd,
  detachedRunByConvoId,
  pendingRunEndByConvoId,
  stopRequestedByConvoId,
  clearSupersededRunMarkers,
} from '../queue';

const conversationId = 'thread-1';
const run: DetachedRun = {
  userMessageId: 'user-2',
  responseMessageId: 'reply-2',
  generationCreatedAt: 2000,
};
const reply = (extra: Partial<TMessage> = {}): TMessage =>
  ({
    messageId: 'reply-2',
    conversationId,
    parentMessageId: 'user-2',
    isCreatedByUser: false,
    text: 'Done',
    createdAt: new Date(2500).toISOString(),
    ...extra,
  }) as TMessage;

const left = () => {
  const store = createStore();
  store.set(detachedRunByConvoId(conversationId), run);
  return store;
};

describe('first-turn queue ownership', () => {
  const composer = queuedMessagesByConvoId(Constants.NEW_CONVO);
  const first = {
    id: 'one',
    text: 'first follow-up',
    createdAt: 1,
    files: [{ file_id: 'attachment' }],
  };
  const second = { id: 'two', text: 'second follow-up', createdAt: 2 };
  it('moves only the original rows when a late reply names the chat', () => {
    const store = createStore();
    store.set(composer, [first]);
    expect(detachFirstQueue(store, 'first-request')).toBe(true);
    expect(store.get(composer)).toEqual([]);
    store.set(composer, [second]);
    expect(settleFirstQueue(store, 'first-request', 'first-chat')).toBe(true);
    expect(settleFirstQueue(store, 'first-request', 'first-chat')).toBe(false);
    expect(store.get(composer)).toEqual([second]);
    expect(store.get(queuedMessagesByConvoId('first-chat'))).toEqual([first]);
  });
  const held = (request: string) => ({
    ...first,
    needsExplicitSend: true,
    heldFirstTurn: { request, replyId: `${request}-reply` },
  });
  /** `first` queued behind a turn that failed to start, held back in the composer. */
  const failed = (request: string) => {
    const store = createStore();
    store.set(composer, [first]);
    detachFirstQueue(store, request);
    settleFirstQueue(store, request, null, `${request}-reply`);
    return store;
  };

  it('holds a failed row as manual-only and leaves it in the composer on another detach', () => {
    const store = failed('failed');
    store.set(composer, [...store.get(composer), second]);
    detachFirstQueue(store, 'second', 'second-chat');
    expect(store.get(composer)).toEqual([held('failed')]);
    expect(store.get(queuedMessagesByConvoId('second-chat'))).toEqual([second]);
  });

  it('lets a retry from the failed screen take the row along, still manual-only', () => {
    const store = failed('failed');
    adoptFirstQueue(store, [{ messageId: 'failed-reply' } as TMessage]);
    detachFirstQueue(store, 'retry', 'retried-chat');
    expect(store.get(composer)).toEqual([]);
    expect(store.get(queuedMessagesByConvoId('retried-chat'))).toEqual([
      { ...first, needsExplicitSend: true },
    ]);
  });

  it('keeps the row out of a send from a screen without the failed turn', () => {
    const store = failed('failed');
    adoptFirstQueue(store, [{ messageId: 'another-reply' } as TMessage]);
    expect(store.get(composer)).toEqual([held('failed')]);
  });

  it('moves a held row to the chat its request turns out to have started, once', () => {
    const store = failed('lost-reply');
    settleFirstQueue(store, 'lost-reply', 'started-chat');
    settleFirstQueue(store, 'lost-reply', 'started-chat');
    expect(store.get(composer)).toEqual([]);
    expect(store.get(queuedMessagesByConvoId('started-chat'))).toEqual([
      { ...first, needsExplicitSend: true },
    ]);
  });
});

describe('parkDetachedRunEnd', () => {
  it('parks the end the stored reply tells, under its conversation, and retires the marker', () => {
    const store = left();

    parkDetachedRunEnd(store, conversationId, run, [reply()]);

    expect(store.get(detachedRunByConvoId(conversationId))).toBeNull();
    expect(store.get(pendingRunEndByConvoId(conversationId))).toMatchObject({
      conversationId,
      outcome: 'completed',
      generationCreatedAt: 2000,
      responseMessageId: 'reply-2',
    });
  });

  it('releases the local queue from the completed admitted successor', () => {
    const store = left();
    store.set(settledQueuedTurnReceiptsByConvoId(conversationId), [
      {
        clientRequestId: 'queued-request',
        status: 'admitted',
        effectivePredecessorCreatedAt: 2000,
        generationCreatedAt: 3000,
      },
    ]);
    const terminal = {
      createdAt: 3000,
      status: 'complete',
      userMessageId: 'successor-user',
      responseMessageId: 'successor-reply',
    } as const;
    const successor = reply({
      messageId: terminal.responseMessageId,
      parentMessageId: terminal.userMessageId,
    });
    parkDetachedRunEnd(store, conversationId, run, [reply(), successor], terminal);
    expect(store.get(pendingRunEndByConvoId(conversationId))).toMatchObject({
      generationCreatedAt: 3000,
      responseMessageId: 'successor-reply',
    });
  });

  it('parks a stopped or failed reply as such, so nothing queued is sent on its account', () => {
    const stopped = left();
    parkDetachedRunEnd(stopped, conversationId, run, [reply({ unfinished: true })]);
    expect(stopped.get(pendingRunEndByConvoId(conversationId))).toMatchObject({
      outcome: 'aborted',
    });

    const failed = left();
    parkDetachedRunEnd(failed, conversationId, run, [reply({ error: true })]);
    expect(failed.get(pendingRunEndByConvoId(conversationId))).toMatchObject({ outcome: 'error' });
  });

  it('keeps the marker while no reply of the run is stored, for the next visit to try again', () => {
    const store = left();

    parkDetachedRunEnd(store, conversationId, run, []);
    /** A reply written before the run began is not its reply. */
    parkDetachedRunEnd(store, conversationId, run, [
      reply({ createdAt: new Date(1000).toISOString() }),
    ]);

    expect(store.get(detachedRunByConvoId(conversationId))).toBe(run);
    expect(store.get(pendingRunEndByConvoId(conversationId))).toBeNull();
  });

  it('retires a run the reader stopped without parking an end, leaving the queue to them', () => {
    const store = left();
    store.set(stopRequestedByConvoId(conversationId), { generationCreatedAt: 2000 });

    parkDetachedRunEnd(store, conversationId, run, [reply()]);

    expect(store.get(detachedRunByConvoId(conversationId))).toBeNull();
    expect(store.get(pendingRunEndByConvoId(conversationId))).toBeNull();
  });

  it('does nothing for a marker that has been replaced since it was read', () => {
    const store = left();
    const newer = { ...run, generationCreatedAt: 3000 };
    store.set(detachedRunByConvoId(conversationId), newer);

    parkDetachedRunEnd(store, conversationId, run, [reply()]);

    expect(store.get(detachedRunByConvoId(conversationId))).toBe(newer);
    expect(store.get(pendingRunEndByConvoId(conversationId))).toBeNull();
  });
});

describe('settleDetachedRun', () => {
  it('retires the marker of the run whose end was published, and of no other', () => {
    const store = left();

    settleDetachedRun(store, { conversationId, generationCreatedAt: 9000 });
    expect(store.get(detachedRunByConvoId(conversationId))).toBe(run);

    settleDetachedRun(store, { conversationId: 'another', generationCreatedAt: 2000 });
    expect(store.get(detachedRunByConvoId(conversationId))).toBe(run);

    settleDetachedRun(store, { conversationId, generationCreatedAt: 2000 });
    expect(store.get(detachedRunByConvoId(conversationId))).toBeNull();
  });

  it('retires it for an end that names no generation', () => {
    const store = left();
    settleDetachedRun(store, { conversationId });
    expect(store.get(detachedRunByConvoId(conversationId))).toBeNull();
  });
});

describe('clearSupersededRunMarkers', () => {
  it('drops the markers of an earlier run, and keeps those of the run attached to again', () => {
    const store = left();
    store.set(stopRequestedByConvoId(conversationId), { generationCreatedAt: 2000 });

    clearSupersededRunMarkers(store, conversationId, (createdAt) => createdAt === 2000);
    expect(store.get(detachedRunByConvoId(conversationId))).toBe(run);
    expect(store.get(stopRequestedByConvoId(conversationId))).toEqual({
      generationCreatedAt: 2000,
    });

    clearSupersededRunMarkers(store, conversationId, (createdAt) => createdAt === 3000);
    expect(store.get(detachedRunByConvoId(conversationId))).toBeNull();
    expect(store.get(stopRequestedByConvoId(conversationId))).toBeNull();
  });
});
