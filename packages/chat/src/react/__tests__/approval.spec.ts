import { createStore } from 'jotai';
import { attachRunApprovalAtom, liveApprovalModeFamily, runApprovalFamily } from '../approval';
import { activeGenerationCreatedAtByConvoId } from '../steer/atoms';

const conversationId = 'conversation-1';
const live = liveApprovalModeFamily(conversationId);

function attach(store: ReturnType<typeof createStore>, createdAt: number, readAt: number) {
  store.set(attachRunApprovalAtom, { conversationId, createdAt, mode: 'ask', readAt });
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

  it('is not restored over a pick by a status read before it', () => {
    const store = createStore();
    attach(store, 10, 100);
    store.set(runApprovalFamily(conversationId), { pickedAt: 150 });
    expect(store.get(live)).toBeUndefined();
    attach(store, 10, 120);
    expect(store.get(live)).toBeUndefined();
    attach(store, 10, 200);
    expect(store.get(live)).toBe('ask');
  });

  it('is dropped when a later run reports none', () => {
    const store = createStore();
    attach(store, 10, 100);
    store.set(attachRunApprovalAtom, { conversationId, createdAt: 10, readAt: 200 });
    expect(store.get(live)).toBeUndefined();
  });
});
