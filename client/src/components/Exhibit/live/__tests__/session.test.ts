import { AxiosError, AxiosHeaders } from 'axios';
import { QueryClient } from '@tanstack/react-query';
import { dataService } from 'librechat-data-provider';
import type {
  TArtifactError,
  TLiveAnswer,
  TLiveCall,
  TLiveQuestion,
} from 'librechat-data-provider';
import type { LiveSession, SessionDeps } from '../session';
import type { BrowserAnswer } from '../browser';
import { createMemory, resultKey } from '../memory';
import { createSession } from '../session';

/** What is used of a response. jsdom has none of its own. */
interface Answer extends Pick<Response, 'ok' | 'status'> {
  body: { getReader: () => object; cancel: () => Promise<void> };
}
const mockRun = jest.fn<Promise<Answer>, Parameters<typeof dataService.runArtifactCalls>>();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const replaced = {
    runArtifactCalls: (...call: Parameters<typeof mockRun>) => mockRun(...call),
    getArtifactQuestion: jest.fn(),
    answerArtifactQuestion: jest.fn(),
    withdrawArtifactConsent: jest.fn(),
  };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
let mockBrowser: BrowserAnswer;
jest.mock('../browser', () => ({ checkBrowser: async () => mockBrowser }));

const getQuestion = jest.mocked(dataService.getArtifactQuestion);
const answerQuestion = jest.mocked(dataService.answerArtifactQuestion);
const withdraw = jest.mocked(dataService.withdrawArtifactConsent);

const declared = (server: string, refresh?: number): TLiveCall => ({
  server,
  tool: 'read',
  arguments: {},
  params: {},
  ...(refresh && { refresh }),
});
const calls = { sales: declared('warehouse', 90), crm: declared('crm') };

/** What the server knows: who asks, and how each call ends. */
let user: string;
let answers: Record<string, TLiveAnswer>;
let requests: string[][];
let httpStatus: number;
let gate: Promise<unknown>;
const ok = (total: number): TLiveAnswer => ({
  ok: true,
  result: { content: [], structuredContent: { total } },
});
const no = (code: Extract<TLiveAnswer, { ok: false }>['code']): TLiveAnswer => ({
  ok: false,
  code,
});

const question = (change: Partial<TLiveQuestion> = {}): TLiveQuestion => ({
  user: 'ana',
  maker: { id: 'alex' },
  publisher: { id: 'alex' },
  publishedAt: '2026-12-01T09:00:00.000Z',
  offers: ['sales', 'crm'].map((name) => ({
    name,
    tool: 'read',
    params: {},
    arguments: {},
    server: name,
    kind: 'reads' as const,
    owner: 'deployment' as const,
    isShared: false,
    isAllowed: false,
  })),
  missing: [],
  isAnswered: false,
  stamp: 'one',
  ...change,
});
const allowing = (names: string[]): TLiveQuestion => {
  const { offers } = question();
  return question({
    isAnswered: true,
    stamp: 'two',
    offers: offers.map((offer) => ({ ...offer, isAllowed: names.includes(offer.name) })),
  });
};

/** The server's answer to a choice that was made for another question. */
function changedTo(next: TLiveQuestion): AxiosError {
  const config = { headers: new AxiosHeaders() };
  const data: TArtifactError = { error: { code: 'live_changed', question: next } };
  const response = { data, config, status: 409, headers: {}, statusText: '' };
  return new AxiosError('changed', undefined, config, undefined, response);
}

/** Requests from now on wait for the function that this returns. */
function hold(): () => void {
  let release = () => {};
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

const open = new AbortController().signal;
const ask = async (session: LiveSession, name: string, params = {}, signal = open) =>
  (await session.answer({ name, params, isFresh: false }, signal)).answer;

let client: QueryClient;
const reload = jest.fn();
const start = (change: Partial<SessionDeps> = {}) =>
  createSession({
    calls,
    reload,
    origin: 'https://artifacts.example.com',
    memory: createMemory(client),
    settings: { cacheSeconds: 60, minRefreshSeconds: 60 },
    page: { userId: 'ana', artifactId: 'one', version: 1 },
    ...change,
  });
const until = async (isTrue: () => boolean) => {
  for (let i = 0; i < 100 && !isTrue(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(isTrue()).toBe(true);
};

beforeEach(() => {
  jest.clearAllMocks();
  client = new QueryClient();
  mockBrowser = 'able';
  user = 'ana';
  httpStatus = 200;
  requests = [];
  gate = Promise.resolve();
  answers = { sales: ok(1), crm: ok(2) };
  mockRun.mockImplementation(async (_id, _number, payload, signal) => {
    const names = payload.calls.map(({ name }) => name);
    requests.push(names);
    /** Decided when it arrives, also when the answer takes long. */
    const known = { ...answers };
    await gate;
    signal.throwIfAborted();
    const lines = [
      { user },
      ...names.map((name, index) => ({ index, ...(known[name] ?? no('not_allowed')) })).reverse(),
    ];
    const text = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    const bytes = new TextEncoder().encode(text);
    /** In two parts, cut where no line ends. */
    const parts = [bytes.slice(0, 25), bytes.slice(25)];
    const read = async () => ({ done: parts.length === 0, value: parts.shift() });
    const body = { getReader: () => ({ read, cancel: async () => {} }), cancel: async () => {} };
    return { ok: httpStatus === 200, status: httpStatus, body };
  });
});
afterEach(() => client.clear());

describe('calls of a page', () => {
  it('go out together, once for each, and are used again', async () => {
    const session = start();
    const all = [ask(session, 'sales'), ask(session, 'crm'), ask(session, 'sales')];
    expect(await Promise.all(all)).toEqual([ok(1), ok(2), ok(1)]);
    answers.sales = ok(9);
    expect(await ask(session, 'sales')).toEqual(ok(1));
    expect(await ask(session, 'sales', { region: 'EU' })).toEqual(ok(9));
    expect(requests).toEqual([['sales', 'crm'], ['sales']]);
    expect(getQuestion).not.toHaveBeenCalled();
    expect(session.read().problems.size).toBe(0);
    expect(session.read().readAt).toEqual(expect.any(Number));
  });

  it('are not used again for another person, version or without memory', async () => {
    await ask(start(), 'sales');
    await ask(start({ page: { userId: 'ana', artifactId: 'one', version: 2 } }), 'sales');
    await ask(start({ settings: { cacheSeconds: 0, minRefreshSeconds: 60 } }), 'crm');
    await ask(start({ settings: { cacheSeconds: 0, minRefreshSeconds: 60 } }), 'crm');
    user = 'ben';
    await ask(start({ page: { userId: 'ben', artifactId: 'one', version: 1 } }), 'sales');
    expect(requests).toEqual([['sales'], ['sales'], ['crm'], ['crm'], ['sales']]);
  });

  it('are told when to ask again, not more often than allowed, and not after a final answer', async () => {
    const session = start({
      calls: { sales: declared('warehouse', 90), often: declared('warehouse', 5) },
    });
    const refreshOf = async (name: string) =>
      (await session.answer({ name, params: {}, isFresh: false }, open)).refresh;
    answers.often = no('busy');
    expect(await refreshOf('sales')).toBe(90);
    expect(await refreshOf('often')).toBe(60);
    answers.often = no('not_allowed');
    expect(await refreshOf('often')).toBeUndefined();
    answers.often = { ok: false, code: 'failed', isFinal: true };
    expect(await refreshOf('often')).toBeUndefined();
    answers.often = no('failed');
    expect(await refreshOf('often')).toBe(60);
  });

  it('tell the page neither which sign-in is missing nor that it is of no use to go on', async () => {
    const session = start();
    answers.sales = no('sign_in');
    answers.crm = { ok: false, code: 'failed', isFinal: true };
    const [sales, crm] = await Promise.all(
      ['sales', 'crm'].map((name) => session.answer({ name, params: {}, isFresh: false }, open)),
    );
    expect(sales).toEqual({ answer: { ok: false, code: 'needs_connection' } });
    expect(crm).toEqual({ answer: { ok: false, code: 'failed' } });
    expect(Object.fromEntries(session.read().problems)).toEqual({
      sales: 'sign_in',
      crm: 'failed',
    });
  });

  it('are refused at once when the version does not declare them', async () => {
    const session = start();
    for (const name of ['other', 'toString', '__proto__']) {
      expect(await ask(session, name)).toEqual(no('not_allowed'));
    }
    expect(mockRun).not.toHaveBeenCalled();
    expect(session.read().problems.size).toBe(0);
  });

  it('bring data after the check of the browser has succeeded the second time', async () => {
    mockBrowser = 'unproven';
    const session = start();
    expect(await ask(session, 'sales')).toEqual(no('off'));
    mockBrowser = 'able';
    await session.checkAgain();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(await ask(session, 'sales')).toEqual(ok(1));
  });

  it('end when nobody waits for any of them', async () => {
    gate = new Promise(() => {});
    const session = start();
    const [first, second] = [new AbortController(), new AbortController()];
    const waiting = [
      ask(session, 'sales', {}, first.signal),
      ask(session, 'crm', {}, second.signal),
    ].map((call) => call.catch(() => 'left'));
    await until(() => requests.length === 1);
    const signal = mockRun.mock.calls[0][3];
    first.abort();
    expect(signal.aborted).toBe(false);
    second.abort();
    expect(signal.aborted).toBe(true);
    expect(await Promise.all(waiting)).toEqual(['left', 'left']);
  });

  it('bring nothing where the browser cannot keep them, or live data is off', async () => {
    mockBrowser = 'other';
    expect(await ask(start(), 'sales')).toEqual(no('off'));
    mockBrowser = 'unproven';
    expect(await ask(start(), 'sales')).toEqual(no('off'));
    mockBrowser = 'able';
    const session = start({ settings: undefined });
    expect(await ask(session, 'sales')).toEqual(no('off'));
    expect(session.read().end).toBe('off');
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('stop and forget when another person has signed in', async () => {
    const session = start();
    await ask(session, 'crm');
    user = 'ben';
    expect(await ask(session, 'sales')).toEqual(no('off'));
    expect(session.read().end).toBe('foreign');
    expect(await ask(session, 'crm')).toEqual(no('off'));
    expect(createMemory(client).forget()).toBe(0);
  });

  it.each([
    ['another person has signed in', 'foreign', () => (user = 'ben')],
    ['live data is switched off', 'off', () => (httpStatus = 403)],
  ])('show and keep nothing that arrives after %s', async (_name, end, change) => {
    const session = start();
    let release = () => {};
    gate = new Promise<void>((resolve) => (release = resolve));
    const early = ask(session, 'sales');
    await until(() => requests.length === 1);
    /** The first request goes on as it began, while the second finds out. */
    const [first] = mockRun.mock.results;
    gate = Promise.resolve();
    const late = first.value;
    change();
    expect(await ask(session, 'crm')).toEqual(no('off'));
    expect(session.read().end).toBe(end);
    [user, httpStatus] = ['ana', 200];
    release();
    expect((await late).ok).toBe(true);
    expect(await early).toEqual(no('off'));
    expect(session.read().readAt).toBeUndefined();
    expect(await ask(start(), 'sales')).toEqual(ok(1));
    expect(requests).toHaveLength(3);
  });

  it('stop when live data is switched off, and wait when there are too many', async () => {
    httpStatus = 429;
    const session = start();
    expect(await ask(session, 'sales')).toEqual(no('busy'));
    expect(session.read().problems.get('sales')).toBe('busy');
    httpStatus = 403;
    expect(await ask(session, 'sales')).toEqual(no('off'));
    expect(session.read().end).toBe('off');
  });
});

describe('consent', () => {
  const declined = () => {
    answers = { sales: no('declined'), crm: no('declined') };
    getQuestion.mockResolvedValue(question());
  };

  it('is asked once for all calls, which wait for it', async () => {
    declined();
    const session = start();
    const waiting = [ask(session, 'sales'), ask(session, 'crm')];
    await until(() => session.read().dialog === 'page');
    answers.sales = ok(1);
    answerQuestion.mockResolvedValue(allowing(['sales']));
    expect(await session.allow(['sales'])).toBe('saved');
    expect(await Promise.all(waiting)).toEqual([ok(1), no('declined')]);
    expect(answerQuestion).toHaveBeenCalledWith('one', 1, { stamp: 'one', allow: ['sales'] });
    expect(getQuestion).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([['sales', 'crm'], ['sales']]);
    expect(session.read().dialog).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
  });

  it('keeps no result of a call that is left out when the page asks again', async () => {
    const earlier = start();
    expect(await ask(earlier, 'sales')).toEqual(ok(1));
    answers.crm = no('declined');
    getQuestion.mockResolvedValue({ ...allowing(['sales']), isAnswered: false });
    const session = start();
    const waiting = ask(session, 'crm');
    await until(() => session.read().dialog === 'page');
    answers = { sales: no('declined'), crm: ok(2) };
    answerQuestion.mockResolvedValue(allowing(['crm']));
    expect(await session.allow(['crm'])).toBe('saved');
    expect(await waiting).toEqual(ok(2));
    getQuestion.mockResolvedValue(allowing(['crm']));
    expect(await ask(start(), 'sales')).toEqual(no('declined'));
  });

  it('is not asked again after "Not now", also not by a page that keeps calling', async () => {
    declined();
    const session = start();
    const waiting = ask(session, 'sales');
    await until(() => session.read().dialog === 'page');
    session.dismiss();
    expect(await waiting).toEqual(no('declined'));
    expect(await ask(session, 'sales', { region: 'EU' })).toEqual(no('declined'));
    expect(await ask(session, 'crm')).toEqual(no('declined'));
    session.refresh();
    expect(await ask(session, 'crm')).toEqual(no('declined'));
    expect(requests).toHaveLength(1);
    expect(session.read().dialog).toBeUndefined();
  });

  it('shows no dialog when there is nothing to allow', async () => {
    declined();
    const missing = [{ name: 'crm', server: 'crm', code: 'not_allowed' as const }];
    getQuestion.mockResolvedValue(question({ offers: [], missing, isAnswered: true }));
    const session = start();
    const before = Date.now();
    expect(await ask(session, 'crm')).toEqual(no('declined'));
    expect(Date.now() - before).toBeGreaterThan(900);
    expect(session.read().dialog).toBeUndefined();
    expect(session.read().question?.missing).toEqual(missing);
  });

  it('is asked for later when a server could not be looked at the first time', async () => {
    const session = start();
    answers = { sales: no('declined'), crm: no('declined') };
    const [sales, crm] = question().offers;
    const missing = [{ name: 'crm', server: 'crm', code: 'timeout' as const }];
    getQuestion.mockResolvedValue(question({ offers: [sales], missing }));
    answerQuestion.mockResolvedValue(
      question({ offers: [{ ...sales, isAllowed: false }], missing, isAnswered: true }),
    );
    const both = Promise.all([ask(session, 'sales'), ask(session, 'crm')]);
    await until(() => session.read().dialog === 'page');
    expect(await session.allow([])).toBe('saved');
    /** The page learns no more than that it has no answer. The person does. */
    expect(await both).toEqual([no('declined'), no('declined')]);
    expect(Object.fromEntries(session.read().problems)).toEqual({
      sales: 'declined',
      crm: 'timeout',
    });

    expect(session.refresh()).toBe(true);
    getQuestion.mockResolvedValue(question({ offers: [sales, crm] }));
    const before = requests.length;
    expect(await ask(session, 'sales')).toEqual(no('declined'));
    expect(requests).toHaveLength(before);
    const again = ask(session, 'crm');
    await until(() => session.read().dialog === 'page');
    session.dismiss();
    expect(await again).toEqual(no('declined'));
    /** They have closed it themselves, so nothing opens it again. */
    session.refresh();
    expect(await ask(session, 'crm')).toEqual(no('declined'));
    expect(session.read().dialog).toBeUndefined();
  });

  it('shows what has changed since it was asked', async () => {
    declined();
    const session = start();
    void ask(session, 'sales');
    await until(() => session.read().dialog === 'page');
    const next = question({ stamp: 'later' });
    answerQuestion.mockRejectedValueOnce(changedTo(next));
    expect(await session.allow(['sales'])).toBe('changed');
    expect(session.read()).toMatchObject({ dialog: 'page', question: { stamp: 'later' } });
    session.dismiss();
  });

  it('can be taken back, which empties the memory and does not ask at once', async () => {
    const session = start();
    await ask(session, 'sales');
    withdraw.mockResolvedValue({ withdrawn: true });
    session.review();
    expect(session.read().dialog).toBe('person');
    expect(await session.withdraw()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(createMemory(client).forget()).toBe(0);
    declined();
    expect(await ask(session, 'sales')).toEqual(no('declined'));
    expect(session.read().dialog).toBeUndefined();
    expect(getQuestion).not.toHaveBeenCalled();
  });

  it('is known to be saved when only the answer to it was lost', async () => {
    declined();
    const session = start();
    const waiting = ask(session, 'sales');
    await until(() => session.read().dialog === 'page');
    answers.sales = ok(1);
    answerQuestion.mockRejectedValue(new Error('down'));
    expect(await session.allow(['sales'])).toBe('failed');
    expect(session.read().dialog).toBe('page');
    getQuestion.mockResolvedValue(allowing(['sales']));
    expect(await session.allow(['sales'])).toBe('saved');
    expect(await waiting).toEqual(ok(1));
  });

  it('is not said to be saved when a call it is about cannot be looked at', async () => {
    const session = start();
    getQuestion.mockResolvedValue(allowing(['sales', 'crm']));
    session.review();
    expect(await session.ask()).toBe('asked');
    answerQuestion.mockRejectedValue(new Error('offline'));
    const [sales] = allowing(['sales']).offers;
    const asked = session.read().question;
    const silent = {
      ...allowing(['sales']),
      offers: [sales],
      missing: [{ name: 'crm', server: 'crm', code: 'timeout' as const }],
    };
    getQuestion.mockResolvedValue(silent);
    /** On the server the call that was left out is still allowed, however often it is tried. */
    expect(await session.allow(['sales'])).toBe('failed');
    expect(session.read()).toMatchObject({ dialog: 'person' });
    expect(session.read().question).toBe(asked);
    expect(await session.allow(['sales'])).toBe('failed');
    expect(session.read().question).toBe(asked);

    /** Also after the server has asked again, without the call that it cannot look at. */
    answerQuestion.mockRejectedValueOnce(changedTo(silent));
    expect(await session.allow(['sales'])).toBe('changed');
    expect(session.read().question).toEqual(silent);
    expect(await session.allow(['sales'])).toBe('failed');
    expect(session.read().dialog).toBe('person');
  });

  it('is not shown to, or given by, another person who has signed in', async () => {
    const session = start();
    await ask(session, 'sales');
    getQuestion.mockResolvedValue(question({ user: 'ben' }));
    session.review();
    expect(await session.ask()).toBe('failed');
    expect(session.read()).toMatchObject({ end: 'foreign', question: undefined });
    expect(session.read().dialog).toBeUndefined();
    expect(createMemory(client).forget()).toBe(0);
  });

  describe('that is given while a call is on its way', () => {
    /** One call waits for the server, and another has made the dialog open. */
    async function setOff() {
      const release = hold();
      const session = start();
      const slow = ask(session, 'sales');
      await until(() => requests.length === 1);
      gate = Promise.resolve();
      answers.crm = no('declined');
      const [sales, crm] = question().offers;
      getQuestion.mockResolvedValue(question({ offers: [{ ...sales, isAllowed: true }, crm] }));
      const other = ask(session, 'crm');
      await until(() => session.read().dialog === 'page');
      return { session, slow, other, release };
    }

    it('decides about its result as well, and clears what the page shows', async () => {
      const { session, slow, other, release } = await setOff();
      answerQuestion.mockResolvedValue(allowing(['crm']));
      answers.crm = ok(2);
      expect(await session.allow(['crm'])).toBe('saved');
      release();
      expect(await slow).toEqual(no('declined'));
      expect(await other).toEqual(ok(2));
      expect(requests.flat().filter((name) => name === 'sales')).toHaveLength(1);
      expect(createMemory(client).forget()).toBe(1);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('lets the server decide again when it is not known what was saved', async () => {
      const { session, slow, release } = await setOff();
      answerQuestion.mockRejectedValue(new Error('offline'));
      getQuestion.mockRejectedValue(new Error('offline'));
      expect(await session.allow(['crm'])).toBe('failed');
      answers.sales = no('declined');
      release();
      session.dismiss();
      expect(await slow).toEqual(no('declined'));
    });

    it('holds for the same page in another place', async () => {
      const release = hold();
      const [one, other] = [start(), start()];
      const slow = ask(one, 'sales');
      await until(() => requests.length === 1);
      withdraw.mockResolvedValue({ withdrawn: true });
      await other.withdraw();
      declined();
      release();
      getQuestion.mockResolvedValue(allowing([]));
      expect(await slow).toEqual(no('declined'));
    });
  });

  it('leaves nothing in memory when it is not known whether it has arrived', async () => {
    const session = start();
    await ask(session, 'sales');
    withdraw.mockRejectedValue(new Error('offline'));
    expect(await session.withdraw()).toBe(false);
    expect(createMemory(client).forget()).toBe(0);
    await ask(session, 'sales');
    getQuestion.mockResolvedValueOnce(allowing(['sales']));
    await session.ask();
    answerQuestion.mockRejectedValue(new Error('offline'));
    getQuestion.mockRejectedValue(new Error('offline'));
    expect(await session.allow([])).toBe('failed');
    expect(createMemory(client).forget()).toBe(0);
  });

  it('is not hidden by a question from before it', async () => {
    let give = (_question: TLiveQuestion) => {};
    const session = start();
    getQuestion.mockReturnValueOnce(
      new Promise((resolve) => {
        give = resolve;
      }),
    );
    session.review();
    const asking = session.ask();
    withdraw.mockResolvedValue({ withdrawn: true });
    await start().withdraw();
    getQuestion.mockResolvedValue(question());
    give(allowing(['sales']));
    expect(await asking).toBe('asked');
    expect(session.read().question).toEqual(question());
  });

  it('is not taken back for another person who has signed in', async () => {
    const session = start();
    withdraw.mockResolvedValue({ withdrawn: false, isForeign: true });
    session.review();
    expect(await session.withdraw()).toBe(false);
    expect(withdraw).toHaveBeenCalledWith('one', 'ana');
    expect(session.read()).toMatchObject({ end: 'foreign', dialog: undefined });
  });

  it('keeps no result of a request from before it was taken back', async () => {
    const release = hold();
    const [one, other] = [start(), start()];
    const waiting = ask(one, 'sales');
    await until(() => requests.length === 1);
    withdraw.mockResolvedValue({ withdrawn: true });
    await other.withdraw();
    declined();
    getQuestion.mockResolvedValue(allowing([]));
    release();
    await waiting;
    expect(createMemory(client).forget()).toBe(0);
  });

  it('stays when taking it back has failed', async () => {
    const session = start();
    withdraw.mockRejectedValue(new Error('down'));
    expect(await session.withdraw()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('refresh', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reads again what is older than a moment, and else says so', async () => {
    const session = start();
    await ask(session, 'sales');
    expect(session.refresh()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 11_000);
    expect(session.refresh()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    await ask(session, 'sales');
    expect(requests).toHaveLength(2);
  });

  it('gives a page that asks for it a new result, but not at every moment', async () => {
    const session = start();
    const fresh = () => session.answer({ name: 'sales', params: {}, isFresh: true }, open);
    await fresh();
    await fresh();
    expect(requests).toHaveLength(1);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 11_000);
    await fresh();
    expect(requests).toHaveLength(2);
  });

  it('is there at once after something has failed', async () => {
    answers.sales = no('failed');
    const session = start();
    await ask(session, 'sales');
    expect(session.refresh()).toBe(true);
    expect(session.read().problems.size).toBe(0);
  });
});

describe('memory', () => {
  it('has room for so much, and lets go what was not used for longest', () => {
    const memory = createMemory(client);
    const key = (name: string) =>
      resultKey({ userId: 'ana', artifactId: 'one', version: 1 }, name, {});
    const result = { content: [] };
    const now = jest.spyOn(Date, 'now');
    const at = (ms: number) => now.mockReturnValue(1_000_000 + ms);
    at(0);
    memory.keep(key('a'), result, 4_000_000);
    at(1);
    memory.keep(key('b'), result, 4_000_000);
    at(2);
    memory.read(key('a'), 60_000);
    at(3);
    memory.keep(key('c'), result, 4_000_000);
    expect(['a', 'b', 'c'].map((name) => memory.read(key(name), 60_000) !== undefined)).toEqual([
      true,
      false,
      true,
    ]);
    now.mockRestore();
  });
});
