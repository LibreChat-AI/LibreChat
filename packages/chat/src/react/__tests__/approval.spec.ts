import { createStore } from 'jotai';
import type { ApprovalPick } from '../approval';
import {
  runApprovalFamily,
  attachRunApprovalAtom,
  liveApprovalModeFamily,
  settleApprovalPickAtom,
} from '../approval';
import { activeGenerationCreatedAtByConvoId } from '../steer/atoms';

const conversationId = 'conversation-1';
const live = liveApprovalModeFamily(conversationId);

function attach(store: ReturnType<typeof createStore>, createdAt: number, askedAt?: number) {
  store.set(attachRunApprovalAtom, { conversationId, createdAt, mode: 'ask', askedAt });
  store.set(activeGenerationCreatedAtByConvoId(conversationId), createdAt);
}

describe("an attached run's approval mode", () => {
  it('holds for that run alone', () => {
    const store = createStore();
    attach(store, 10, 100);
    expect(store.get(live)).toBe('ask');
    store.set(activeGenerationCreatedAtByConvoId(conversationId), 20);
    expect(store.get(live)).toBeUndefined();
    store.set(activeGenerationCreatedAtByConvoId(conversationId), null);
    expect(store.get(live)).toBeUndefined();
  });

  it('replaces a pick only once a status was asked for after the pick was saved', () => {
    const store = createStore();
    const pick: ApprovalPick = { conversationId, mode: 'fullAccess' };
    attach(store, 10, 100);
    store.set(runApprovalFamily(conversationId), { pick });
    attach(store, 10, Number.MAX_SAFE_INTEGER);
    expect(store.get(live)).toBeUndefined();

    const clock = jest.spyOn(Date, 'now').mockReturnValue(150);
    store.set(settleApprovalPickAtom, { ...pick });
    attach(store, 10, 200);
    expect(store.get(live)).toBeUndefined();

    store.set(settleApprovalPickAtom, pick);
    clock.mockRestore();
    for (const askedAt of [undefined, 120, 150]) {
      attach(store, 10, askedAt);
      expect(store.get(live)).toBeUndefined();
    }
    attach(store, 10, 200);
    expect(store.get(live)).toBe('ask');
  });

  it('is dropped when a later run reports none', () => {
    const store = createStore();
    attach(store, 10, 100);
    store.set(attachRunApprovalAtom, { conversationId, createdAt: 10, askedAt: 200 });
    expect(store.get(live)).toBeUndefined();
  });
});
