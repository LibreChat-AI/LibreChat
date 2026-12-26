import { AxiosError, AxiosHeaders } from 'axios';
import type { TArtifactSlot } from 'librechat-data-provider';
import type { SlotWords, Slots } from '../slots';
import type { HostContext } from '../../bridge';
import { connectSlots, createExchange } from '../slots';

const shown: TArtifactSlot = {
  isShown: true,
  artifactId: 'inner',
  version: 3,
  title: 'Stock',
  kind: 'html',
  url: 'https://artifacts.example.com/exhibit/b/files/index.html',
  scope: 'https://artifacts.example.com/exhibit/b/files/',
  expiresAt: '2027-01-01T00:00:00.000Z',
};
const refuse = (status: number) => {
  const config = { headers: new AxiosHeaders() };
  const response = { status, config, data: null, statusText: '', headers: {} };
  return new AxiosError('', undefined, config, null, response);
};
const open = jest.fn<Promise<TArtifactSlot>, [string]>();

beforeEach(() => {
  jest.useFakeTimers();
  open.mockReset().mockResolvedValue(shown);
});
afterEach(() => jest.useRealTimers());

describe('the answers for tickets', () => {
  it('asks once for each, also while the first answer is on its way', async () => {
    const { ask } = createExchange(open);
    const answers = await Promise.all([ask('a'), ask('a'), ask('b')]);
    expect(answers).toEqual([shown, shown, shown]);
    await ask('a');
    expect(open.mock.calls).toEqual([['a'], ['b']]);
  });

  it.each([
    [500, 5_000],
    [429, 60_000],
  ])('asks again after a failure with %i, but not before %i ms', async (status, ms) => {
    open.mockRejectedValueOnce(refuse(status));
    const { ask } = createExchange(open);
    expect(await ask('a')).toBe('failed');
    jest.advanceTimersByTime(ms - 1);
    expect(await ask('a')).toBe('failed');
    expect(open).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(await ask('a')).toBe(shown);
  });

  it('asks at once when a person wants to try again', async () => {
    const { ask, retry } = createExchange(open);
    await ask('a');
    open.mockRejectedValueOnce(refuse(429)).mockRejectedValueOnce(refuse(404));
    expect(await ask('b')).toBe('failed');
    expect(await ask('c')).toBe('absent');
    ['b', 'unknown'].forEach(retry);
    expect(await Promise.all(['a', 'b', 'c'].map(ask))).toEqual([shown, shown, 'absent']);
    expect(open.mock.calls).toEqual([['a'], ['b'], ['c'], ['b']]);
    /** Also for one that is known, whose own address may have stopped to work. */
    retry('a');
    await ask('a');
    expect(open).toHaveBeenCalledTimes(5);
  });

  it('asks again while an answer is on its way only when a person wants it', async () => {
    const { ask, retry } = createExchange(open);
    let answer = (_slot: TArtifactSlot) => {};
    open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const first = ask('a');
    jest.advanceTimersByTime(3_600_000);
    void ask('a');
    expect(open).toHaveBeenCalledTimes(1);
    retry('a');
    expect(await ask('a')).toBe(shown);
    answer({ ...shown, title: 'Late' });
    expect(await first).toMatchObject({ title: 'Late' });
    expect(await ask('a')).toBe(shown);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('does not ask again for one that the server does not know', async () => {
    open.mockRejectedValue(refuse(404));
    const { ask } = createExchange(open);
    expect(await ask('a')).toBe('absent');
    jest.advanceTimersByTime(3_600_000);
    expect(await ask('a')).toBe('absent');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('asks for as many as a version can name', async () => {
    const { ask } = createExchange(open);
    for (let i = 0; i < 25; i++) {
      await ask(`${i}`);
    }
    expect(open).toHaveBeenCalledTimes(20);
  });
});

describe('the places of a page', () => {
  const words: SlotWords = {
    failed: 'Failed',
    again: 'Again',
    absent: 'Not available',
    strict: 'Not here',
    alone: 'Open it by itself',
  };
  const context: HostContext = { theme: 'light', styles: { variables: {} } };
  const onLink = jest.fn();
  const onLost = jest.fn();
  const view = {};
  /** Our page for a place, inside an artifact, inside the page around that. */
  const placeIn = (around: object) => ({
    closed: false,
    parent: { parent: around },
    location: { replace: jest.fn<void, [string]>() },
  });
  type Place = Omit<ReturnType<typeof placeIn>, 'parent'> & { parent: object };
  const PAGE = 'https://artifacts.example.com/exhibit/a/';
  const portOf = () => ({ postMessage: jest.fn(), close: jest.fn(), onmessage: null });
  type Port = Omit<ReturnType<typeof portOf>, 'onmessage'> & {
    onmessage: ((event: { data: object }) => void) | null;
  };
  let slots: ReturnType<typeof connectSlots>;

  const connect = (more: Partial<Slots> = {}) => {
    const frame = document.createElement('iframe');
    Object.defineProperty(frame, 'contentWindow', { value: view });
    slots = connectSlots(frame, `${PAGE}view`, context, words, {
      open,
      onLink,
      onLost,
      onLinkRefused: jest.fn(),
      ...more,
    });
  };
  const send = async (source: Place, params: object, change: object = {}): Promise<Port> => {
    const port: Port = portOf();
    const data = { method: 'exhibit/embed', params };
    const event = { source, data, origin: 'null', ports: [port], ...change };
    window.dispatchEvent(Object.assign(new Event('message'), event));
    await jest.advanceTimersByTimeAsync(0);
    return port;
  };
  const keyOf = ({ location }: Place): string | null => {
    const { hash } = new URL(location.replace.mock.lastCall?.[0] ?? PAGE);
    return new URLSearchParams(hash.slice(1)).get('key');
  };
  /** What our page does: it asks, is led to its own address with a key, and asks with that. */
  const knock = async (source: Place, ticket = 'a'): Promise<Port> => {
    await send(source, { ticket, name: 'stock' });
    return send(source, { ticket, name: 'stock', key: keyOf(source) });
  };
  const said = (port: Port, method: string) =>
    port.postMessage.mock.calls.filter(([data]) => data.method === method).map(([data]) => data);
  afterEach(() => slots.close());

  it('tells a place where its artifact is, and nothing that the person did not get', async () => {
    connect();
    const port = await knock(placeIn(view));
    const { url, scope, title } = shown;
    expect(said(port, 'exhibit/embedded')).toEqual([
      { method: 'exhibit/embedded', params: { url, scope, title } },
    ]);
    const [{ params }] = said(port, 'ui/notifications/host-context-changed');
    expect(params.places.nested).toEqual({
      text: 'Open it by itself',
      url: expect.stringMatching(/\/a\/inner\b/),
    });
  });

  it('leads whatever asks to our page first, and answers only what has the key from there', async () => {
    connect();
    const place = placeIn(view);
    const asked = { ticket: 'a', name: 'stock' };
    const first = await send(place, asked);
    expect(first.close).toHaveBeenCalled();
    const [address] = place.location.replace.mock.calls[0];
    expect(address.split('#')[0]).toBe(`${PAGE}embed/stock`);
    const key = keyOf(place);
    expect(key).toHaveLength(36);

    const ports = [
      first,
      await send(placeIn(view), { ...asked, key }),
      await send(place, { ...asked, key: 'made-up' }),
      /** That one was led there again, so this key is an old one. */
      await send(place, { ...asked, key }),
    ];
    expect(open).not.toHaveBeenCalled();
    ports.forEach((port) => expect(port.postMessage).not.toHaveBeenCalled());

    const last = { ...asked, key: keyOf(place) };
    expect(said(await send(place, last), 'exhibit/embedded')).toHaveLength(1);
    /** A key is good for one request. */
    expect(said(await send(place, last), 'exhibit/embedded')).toHaveLength(0);
  });

  const asked = { ticket: 'a', name: 'stock' };
  it.each<[string, Place, object, object]>([
    ['another window', placeIn({}), asked, {}],
    ['the artifact itself', { ...placeIn(view), parent: view }, asked, {}],
    ['a page with an origin', placeIn(view), asked, { origin: 'https://example.com' }],
    ['a ticket that is no text', placeIn(view), { name: 'stock' }, {}],
    ['a ticket that is too long', placeIn(view), { ...asked, ticket: 'x'.repeat(1_025) }, {}],
    ['a name that is a path', placeIn(view), { ...asked, name: '../../b/view' }, {}],
  ])('does not listen to %s', async (_name, source, params, change) => {
    connect();
    const port = await send(source, params, change);
    expect(source.location.replace).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
  });

  it('says the same for every artifact that cannot be shown', async () => {
    connect();
    open.mockResolvedValueOnce({ isShown: false });
    const params = { text: 'Not available' };
    expect(said(await knock(placeIn(view)), 'exhibit/embedded')).toEqual([
      { method: 'exhibit/embedded', params },
    ]);
  });

  it('offers another try only after a failure, and asks the server for it', async () => {
    connect();
    open.mockRejectedValueOnce(refuse(500));
    const params = { text: 'Failed', again: 'Again' };
    const place = placeIn(view);
    const port = await knock(place);
    expect(said(port, 'exhibit/embedded')).toEqual([{ method: 'exhibit/embedded', params }]);
    /** Loaded again by the page around it, and then by the button. */
    expect(said(await knock(place), 'exhibit/embedded')[0].params).toEqual(params);
    port.onmessage?.({ data: { method: 'exhibit/again' } });
    expect(said(await knock(place), 'exhibit/embedded')[0].params.title).toBe('Stock');
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('takes the button also while the server does not answer', async () => {
    connect();
    open.mockReturnValueOnce(new Promise(() => {}));
    const place = placeIn(view);
    const port = await knock(place);
    expect(port.postMessage).not.toHaveBeenCalled();
    port.onmessage?.({ data: { method: 'exhibit/again' } });
    expect(said(await knock(place), 'exhibit/embedded')).toHaveLength(1);
  });

  it('hears that the address has ended only from a place', async () => {
    connect();
    const tell = (source: object, origin = 'null') =>
      window.dispatchEvent(
        Object.assign(new Event('message'), { source, origin, data: { method: 'exhibit/lost' } }),
      );
    tell(placeIn({}));
    tell({ ...placeIn(view), parent: view });
    tell(placeIn(view), 'https://example.com');
    expect(onLost).not.toHaveBeenCalled();
    tell(placeIn(view));
    expect(onLost).toHaveBeenCalledTimes(1);
  });

  it('answers only the last that a place asked with, and forgets places that are gone', async () => {
    connect();
    const place = placeIn(view);
    const first = await knock(place);
    const second = await knock(place);
    expect(first.close).toHaveBeenCalled();
    place.closed = true;
    await knock(placeIn(view));
    expect(second.close).toHaveBeenCalled();
    slots.send({ ...context, theme: 'dark' });
    expect(said(second, 'ui/notifications/host-context-changed')).toHaveLength(1);
  });

  it('loads a place anew, and asks the server again, when what it shows is to be asked for', async () => {
    connect();
    const place = placeIn(view);
    const first = await knock(place);
    expect(slots.shown()).toEqual([shown.url]);
    open.mockResolvedValueOnce({ isShown: false });
    slots.renew([shown.url]);
    const [address] = place.location.replace.mock.lastCall ?? [''];
    expect(address.split('#')[0]).toBe(`${PAGE}embed/stock?again=1`);
    expect(first.close).toHaveBeenCalled();
    const next = await send(place, { ...asked, key: keyOf(place) });
    expect(said(next, 'exhibit/embedded')[0].params).toEqual({ text: 'Not available' });
    expect(slots.shown()).toEqual([]);
  });

  it('keeps no more than sixty places open', async () => {
    connect();
    for (let i = 0; i < 60; i++) {
      await knock(placeIn(view));
    }
    const late = placeIn(view);
    const port = await knock(late);
    expect(port.close).toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(late.location.replace).not.toHaveBeenCalled();
  });

  it('says so for an artifact whose own scripts were stopped, not for one that asked elsewhere', async () => {
    connect();
    const port = await knock(placeIn(view));
    const report = (url: string) => ({
      method: 'exhibit/report',
      params: {
        status: 'ok',
        errors: [],
        failedRequests: [],
        violations: [{ directive: 'script-src-elem', url }],
      },
    });
    port.onmessage?.({ data: report('https://example.com/a.js') });
    expect(said(port, 'exhibit/hidden')).toEqual([]);
    port.onmessage?.({ data: report('inline') });
    expect(said(port, 'exhibit/hidden')).toEqual([
      { method: 'exhibit/hidden', params: { text: 'Not here' } },
    ]);
  });

  it('answers calls only for an artifact that may read live data here', async () => {
    const call = { id: 1, method: 'tools/call', params: { name: 'rows', arguments: {} } };
    const take = jest.fn().mockResolvedValue({ answer: { ok: true } });
    const serve = jest.fn(() => take);
    connect({ serve });
    const still = await knock(placeIn(view));
    still.onmessage?.({ data: call });
    await jest.advanceTimersByTimeAsync(0);
    expect(still.postMessage).toHaveBeenLastCalledWith({
      id: 1,
      answer: { ok: false, code: 'off' },
    });
    expect(serve).not.toHaveBeenCalled();

    const live = { calls: {} };
    open.mockResolvedValue({ ...shown, live });
    const port = await knock(placeIn(view), 'b');
    port.onmessage?.({ data: call });
    await jest.advanceTimersByTimeAsync(0);
    expect(serve).toHaveBeenCalledWith({ artifactId: 'inner', version: 3, title: 'Stock', live });
    expect(port.postMessage).toHaveBeenLastCalledWith({ id: 1, answer: { ok: true } });
  });
});
