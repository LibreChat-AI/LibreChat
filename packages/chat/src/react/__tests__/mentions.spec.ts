/**
 * @jest-environment jsdom
 */
import type { ChatMentionOption, ChatMentionSource } from '../mentions';
import { createMentionSearch } from '../mentions';

const tables = ['orders', 'order_items', 'visits'].map((label) => ({ id: label, label }));
const fits = (query: string) => tables.filter(({ label }) => label.includes(query));

const source = (over: Partial<ChatMentionSource> = {}): ChatMentionSource => ({
  id: 'tables',
  label: 'Tables',
  search: fits,
  pick: ({ label }) => ({ insert: label }),
  ...over,
});

/** A source whose answers the test gives, in any order. */
function remote(id: string) {
  const asked: Array<{
    query: string;
    signal: AbortSignal;
    answer: (options: readonly ChatMentionOption[]) => Promise<void>;
    fail: () => Promise<void>;
  }> = [];
  const search: ChatMentionSource['search'] = (query, signal) =>
    new Promise((resolve, reject) => {
      asked.push({
        query,
        signal,
        answer: async (options) => resolve(options),
        fail: async () => reject(new Error('offline')),
      });
    });
  return { asked, source: source({ id, label: id, search }) };
}

const labels = (search: ReturnType<typeof createMentionSearch>) =>
  search.getResults().rows.map(({ option }) => option.label);

let reported: jest.SpyInstance;
beforeEach(() => {
  jest.useFakeTimers();
  reported = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  reported.mockRestore();
});

describe('createMentionSearch', () => {
  it('shows what a source answers at once, one change per query', () => {
    const search = createMentionSearch();
    const changed = jest.fn();
    search.subscribe(changed);
    search.ask([source()], 'ord');
    expect(labels(search)).toEqual(['orders', 'order_items']);
    expect(search.getResults()).toMatchObject({ active: 0, pending: false, failed: [] });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('takes 8 options from an answer, or as many as the source says', () => {
    const many = Array.from({ length: 30 }, (_, id) => ({ id: `${id}`, label: `t${id}` }));
    const search = createMentionSearch();
    search.ask([source({ search: () => many })], '');
    expect(labels(search)).toHaveLength(8);
    search.ask([source({ search: () => many, limit: 20 })], '');
    expect(labels(search)).toHaveLength(20);
  });

  it('shows each source as it answers, and keeps the active row when one answers above it', async () => {
    const { asked, source: slow } = remote('dashboards');
    const search = createMentionSearch();
    search.ask([slow, source()], 'ord');
    expect(labels(search)).toEqual(['orders', 'order_items']);
    expect(search.getResults().pending).toBe(true);

    await asked[0].answer([{ id: 'd1', label: 'Order volume' }]);
    expect(labels(search)).toEqual(['Order volume', 'orders', 'order_items']);
    expect(search.getResults()).toMatchObject({ active: 1, pending: false });
  });

  it('aborts a search a newer query replaces and drops its late answer', async () => {
    const { asked, source: slow } = remote('tables');
    const search = createMentionSearch();
    search.ask([slow], 'o');
    search.ask([slow], 'or');
    expect(asked[0].signal.aborted).toBe(true);
    await asked[0].answer([{ id: 'old', label: 'old' }]);
    expect(labels(search)).toEqual([]);

    jest.advanceTimersByTime(150);
    await asked[1].answer([tables[0]]);
    expect(labels(search)).toEqual(['orders']);
  });

  it('waits for typing to rest before asking again a source that answers later', async () => {
    const { asked, source: slow } = remote('tables');
    const local = jest.fn(fits);
    const sources = [slow, source({ id: 'local', search: local })];
    const search = createMentionSearch();
    search.ask(sources, '');
    expect(asked.map(({ query }) => query)).toEqual(['']);
    for (const query of ['o', 'or', 'ord']) search.ask(sources, query);
    expect(asked).toHaveLength(1);
    expect(local.mock.calls.map(([query]) => query)).toEqual(['', 'o', 'or', 'ord']);

    jest.advanceTimersByTime(150);
    expect(asked.map(({ query }) => query)).toEqual(['', 'ord']);

    search.close();
    search.ask(sources, '');
    expect(asked).toHaveLength(3);
  });

  it('keeps only the earlier options that still fit while a source answers', async () => {
    const { asked, source: slow } = remote('tables');
    const search = createMentionSearch();
    search.ask([slow], '');
    await asked[0].answer(tables);
    search.ask([slow], 'Vis');
    expect(labels(search)).toEqual(['visits']);
    expect(search.getResults().pending).toBe(true);
  });

  it('keeps nothing of a source that was replaced by one of the same id', async () => {
    const { asked, source: sales } = remote('tables');
    const { source: web } = remote('tables');
    const search = createMentionSearch();
    search.ask([sales], '');
    await asked[0].answer(tables);
    search.ask([web], '');
    expect(search.getResults()).toMatchObject({ rows: [], pending: true });
  });

  it('asks once for the same query and sources', () => {
    const find = jest.fn(fits);
    const tablesOnly = source({ search: find });
    const search = createMentionSearch();
    const changed = jest.fn();
    search.subscribe(changed);
    search.ask([tablesOnly], 'ord');
    search.move(1);
    search.ask([tablesOnly], 'ord');
    expect(find).toHaveBeenCalledTimes(1);
    expect(search.getResults().active).toBe(1);
    expect(changed).toHaveBeenCalledTimes(2);
    search.close();
    search.ask([tablesOnly], 'ord');
    expect(find).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('offline'))],
    [
      'throws',
      () => {
        throw new Error('offline');
      },
    ],
  ])('names a source that %s and shows the others', async (_how, broken) => {
    const search = createMentionSearch();
    const dashboards = source({ id: 'dashboards', label: 'Dashboards', search: broken });
    search.ask([dashboards, source()], 'vis');
    await Promise.resolve();
    expect(labels(search)).toEqual(['visits']);
    expect(search.getResults()).toMatchObject({ pending: false, failed: [dashboards] });
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it('says nothing of a search that fails because it was aborted', async () => {
    const { asked, source: slow } = remote('tables');
    const search = createMentionSearch();
    search.ask([slow], '');
    search.close();
    await asked[0].fail();
    expect(search.getResults()).toMatchObject({ rows: [], pending: false, failed: [] });
    expect(reported).not.toHaveBeenCalled();
  });

  it('never asks again after it was closed while typing rested', async () => {
    const { asked, source: slow } = remote('tables');
    const search = createMentionSearch();
    search.ask([slow], '');
    search.ask([slow], 'o');
    search.close();
    jest.runAllTimers();
    expect(asked).toHaveLength(1);
  });

  it('moves through every row and around both ends', () => {
    const search = createMentionSearch();
    search.ask([source(), source({ id: 'views' })], 'vis');
    const active = () => search.getResults().active;
    search.move(1);
    expect(active()).toBe(1);
    search.move(1);
    expect(active()).toBe(0);
    search.move(-1);
    expect(active()).toBe(1);
    search.ask([source()], '');
    expect(active()).toBe(0);
  });
});
