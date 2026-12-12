import { createStore } from 'jotai';
import { clearRefusedHandoff, handoffState } from '../state';

const id = '314b8e3d-cab4-4b3f-92e5-88c7a5c6efc0';

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

it('restores only the receipt in session storage, scoped to the owner and conversation', () => {
  const { receipt, key } = handoffState('owner', 'source');
  localStorage.setItem(key, JSON.stringify({ id, outcome: 'admitted' }));
  const store = createStore();
  expect(store.get(receipt)).toBeNull();
  store.set(receipt, { id });
  expect(sessionStorage.getItem(key)).toBe(JSON.stringify({ id }));
  expect(localStorage.getItem(key)).toBe(JSON.stringify({ id, outcome: 'admitted' }));
  const restored = createStore();
  expect(restored.get(handoffState('owner', 'source').receipt)).toEqual({ id });
  expect(restored.get(handoffState('other', 'source').receipt)).toBeNull();
  expect(restored.get(handoffState('owner', 'different').receipt)).toBeNull();
});

it.each([undefined, 'admitted', 'copied', 'denied', 'refused'] as const)(
  'only clears the exact refused confirmation, not %s by receipt lookup',
  (outcome) => {
    const { receipt, key } = handoffState('owner', 'source');
    createStore().set(receipt, { id, outcome });
    expect(clearRefusedHandoff(key, 'different')).toBe(false);
    expect(clearRefusedHandoff(key, id)).toBe(outcome === 'refused');
    expect(createStore().get(handoffState('owner', 'source').receipt)).toEqual(
      outcome === 'refused' ? null : JSON.parse(JSON.stringify({ id, outcome })),
    );
  },
);
