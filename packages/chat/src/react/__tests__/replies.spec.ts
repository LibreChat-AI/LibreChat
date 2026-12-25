import { createStore } from 'jotai';
import { keepReply, readReply, stagePassage } from '../replies';
import { pendingQuotesByConvoId } from '../composer';

const CONVO_ID = 'convo-1';

describe('a reply left unfinished', () => {
  it.each(['constructor', 'toString', '__proto__'])(
    'is kept for the passage "%s", and empty before that',
    (quote) => {
      const store = createStore();
      expect(readReply(store, CONVO_ID, quote)).toBe('');
      expect(keepReply(store, CONVO_ID, quote, readReply(store, CONVO_ID, quote))).toBe(false);

      expect(keepReply(store, CONVO_ID, quote, 'half a thought')).toBe(true);
      expect(readReply(store, CONVO_ID, quote)).toBe('half a thought');
      expect(readReply(store, CONVO_ID, 'another passage')).toBe('');

      expect(keepReply(store, CONVO_ID, quote, '')).toBe(false);
      expect(readReply(store, CONVO_ID, quote)).toBe('');
    },
  );

  it('does not stop the passage from being added alone', () => {
    const store = createStore();
    expect(stagePassage(store, CONVO_ID, 'constructor', '')).toBe('added');
    expect(store.get(pendingQuotesByConvoId(CONVO_ID))).toEqual(['constructor']);
  });
});
