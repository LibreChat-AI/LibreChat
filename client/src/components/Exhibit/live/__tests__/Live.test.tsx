import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TLiveCode, TLiveQuestion } from 'librechat-data-provider';
import type { Member } from '../../embed/useMembers';
import type { BrowserAnswer } from '../browser';
import type { Desk } from '../desk';
import { SESSION_KEY } from '~/utils/redirect';
import { createDesk } from '../desk';
import Live from '../Live';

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
    withdrawArtifactConsent: jest.fn(),
  };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
let mockBrowser: BrowserAnswer;
jest.mock('../browser', () => ({ checkBrowser: async () => mockBrowser }));
jest.mock('~/components/Marketplace/Connect', () => ({
  __esModule: true,
  default: ({ serverName, onConnected }: { serverName: string; onConnected: () => void }) => (
    <button onClick={onConnected}>{`Sign in to ${serverName}`}</button>
  ),
}));

const getQuestion = jest.mocked(dataService.getArtifactQuestion);
const call = (server: string) => ({ server, tool: 'read', arguments: {}, params: {} });
const live = { calls: { sales: call('warehouse'), crm: call('crm') } };
const question: TLiveQuestion = {
  user: 'ana',
  offers: [],
  missing: [{ name: 'crm', server: 'crm', code: 'not_allowed' }],
  stamp: 'one',
  isAnswered: true,
  maker: { id: 'alex' },
  publisher: { id: 'alex' },
  publishedAt: '2026-12-12T09:00:00.000Z',
};

let codes: Record<string, TLiveCode>;
let desk: Desk;
const onReload = jest.fn();
const open = new AbortController().signal;
const ask = (name: string) =>
  act(() => desk.take({ name, params: {}, isFresh: false }, open).then(() => {}));

const memberOf = (change: Partial<Member> = {}): Member => ({
  key: 'one:1',
  desk,
  live,
  version: 1,
  title: 'Sales',
  artifactId: 'one',
  isInside: false,
  ...change,
});

function show(isOn = true, isHidden = false, members = [memberOf()]) {
  const client = new QueryClient();
  const page = (shown: Member[]) => (
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <Live
          title="Sales"
          members={shown}
          page={{ artifactId: 'page', version: 3 }}
          isHidden={isHidden}
          onReload={onReload}
          origin="https://artifacts.example.com"
        />
      </QueryClientProvider>
    </RecoilRoot>
  );
  mockStartup = isOn ? { exhibitsLive: { cacheSeconds: 60, minRefreshSeconds: 60 } } : {};
  const { rerender } = render(page(members));
  return { add: (more: Member[]) => rerender(page([...members, ...more])) };
}
let mockStartup: object;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  useGetUserQuery: () => ({ data: { id: 'ana' } }),
}));

const says = (text: string | RegExp) =>
  waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text));
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  jest.clearAllMocks();
  mockBrowser = 'able';
  codes = {};
  desk = createDesk();
  getQuestion.mockResolvedValue(question);
  mockRun.mockImplementation(async (_id, _number, { calls }) => {
    const lines = calls.map(({ name }, index) =>
      codes[name]
        ? { index, ok: false, code: codes[name] }
        : { index, ok: true, result: { content: [] } },
    );
    const text = [{ user: 'ana' }, ...lines].map((line) => `${JSON.stringify(line)}\n`).join('');
    const parts = [new TextEncoder().encode(text)];
    const read = async () => ({ done: parts.length === 0, value: parts.shift() });
    const body = { getReader: () => ({ read, cancel: async () => {} }), cancel: async () => {} };
    return { ok: true, status: 200, body };
  });
});

it('answers calls that came before it was there, and says when that was', async () => {
  const early = desk.take({ name: 'sales', params: {}, isFresh: false }, open);
  show();
  await act(async () => {
    expect((await early).answer.ok).toBe(true);
  });
  await says(/^Live data, read at /);
  await userEvent.click(button('Refresh live data'));
  await says('This was read a moment ago.');
  expect(onReload).not.toHaveBeenCalled();
});

it('leaves calls waiting while something else is shown in place of the page', async () => {
  show(true, true);
  const answered = jest.fn();
  void desk.take({ name: 'sales', params: {}, isFresh: false }, open).then(answered);
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(answered).not.toHaveBeenCalled();
  expect(mockRun).not.toHaveBeenCalled();
});

it.each<[TLiveCode, string]>([
  ['busy', 'Too many requests at the moment. Refresh in a minute.'],
  ['failed', 'Some data could not be loaded: sales'],
  ['needs_connection', 'Connect to warehouse to see its data.'],
])('says what is wrong when a call ends with %s', async (code, text) => {
  codes = { sales: code };
  show();
  await ask('sales');
  await says(text);
  await userEvent.click(button('Refresh live data'));
  expect(onReload).toHaveBeenCalledTimes(1);
});

it.each([
  ['after it', () => userEvent.click(button('Sign in to warehouse'))],
  ['when the dialog is closed', () => userEvent.keyboard('{Escape}')],
])('has the way to sign in, and loads the page again %s', async (_when, leave) => {
  codes = { sales: 'needs_connection' };
  show();
  await ask('sales');
  await userEvent.click(await screen.findByRole('button', { name: 'Connect' }));
  expect(await screen.findByText('Sign in to warehouse')).toBeInTheDocument();
  await leave();
  await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('Sign in to warehouse')).not.toBeInTheDocument();
});

it('sends the person to the company sign-in, and knows where they come back to', async () => {
  codes = { sales: 'sign_in', crm: 'needs_connection' };
  show();
  mockStartup = { ...mockStartup, openidLoginEnabled: true, serverDomain: '#https://chat.example' };
  await ask('sales');
  await ask('crm');
  await says('Sign in with your company account to see this data.');
  await userEvent.click(button('Sign in'));
  expect(sessionStorage.getItem(SESSION_KEY)).toBe('/a/page?v=3');
  expect(window.location.hash).toBe('#https://chat.example/oauth/openid');
  window.location.hash = '';
  sessionStorage.clear();
});

it('offers no company sign-in where there is none', async () => {
  codes = { sales: 'sign_in' };
  show();
  await ask('sales');
  await says('Sign in with your company account to see this data.');
  expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument();
});

it('says that a person cannot use a server, without what the author calls it', async () => {
  codes = { crm: 'declined' };
  show();
  await ask('crm');
  await says('This page asks for data from servers that you cannot use here.');
  expect(getQuestion).toHaveBeenCalledTimes(1);
});

it.each<[BrowserAnswer, string]>([
  ['other', 'Live data works in Chrome and Edge for now.'],
  ['unproven', 'This browser did not pass the check for live data.'],
])('says why nothing is read in a browser that is %s', async (browser, text) => {
  mockBrowser = browser;
  show();
  await ask('sales');
  await says(text);
  expect(mockRun).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Refresh live data' })).toBeNull();
  if (browser === 'unproven') {
    mockBrowser = 'able';
    await userEvent.click(button('Try again'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
  }
});

it('says that live data is off, where what was allowed can still be taken back', async () => {
  show(false);
  await ask('sales');
  await says('Live data is switched off.');
  expect(button('Access')).toBeEnabled();
});

describe('with another live artifact inside the page', () => {
  const offer = {
    name: 'rows',
    server: 'store',
    tool: 'read',
    arguments: {},
    params: {},
    kind: 'reads' as const,
    owner: 'deployment' as const,
    isShared: false,
    isAllowed: false,
  };
  const asked: TLiveQuestion = { ...question, offers: [offer], missing: [], isAnswered: false };
  let inner: Desk;
  const inside = () =>
    memberOf({
      key: 'two:4',
      desk: inner,
      version: 4,
      title: 'Stock',
      artifactId: 'two',
      isInside: true,
    });
  const askInside = () =>
    act(() => {
      void inner.take({ name: 'sales', params: {}, isFresh: false }, open).catch(() => {});
    });
  beforeEach(() => {
    inner = createDesk();
  });

  it('keeps what the page has when it comes, and asks for it by its own number', async () => {
    const { add } = show();
    await ask('sales');
    add([inside()]);
    await act(() => inner.take({ name: 'sales', params: {}, isFresh: false }, open).then(() => {}));
    expect(mockRun.mock.calls.map(([id, version]) => [id, version])).toEqual([
      ['one', 1],
      ['two', 4],
    ]);
    await says(/^Live data, read at /);
  });

  it('has one line, which names the artifact that has a problem', async () => {
    show(true, false, [memberOf(), inside()]);
    await ask('sales');
    codes = { sales: 'failed' };
    await askInside();
    await says('Some data could not be loaded: Stock (sales)');
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('asks about one at a time, and says where it is', async () => {
    getQuestion.mockResolvedValue(asked);
    codes = { sales: 'declined' };
    show(true, false, [memberOf(), inside()]);
    act(() => {
      void desk.take({ name: 'sales', params: {}, isFresh: false }, open).catch(() => {});
    });
    await askInside();
    const first = await screen.findByRole('dialog');
    expect(first).toHaveTextContent('Sales');
    expect(first).not.toHaveTextContent('Shown inside');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Shown insideSales'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Stock');
  });

  it('keeps the dialog that a person is reading when the page asks meanwhile', async () => {
    getQuestion.mockResolvedValue(asked);
    codes = { sales: 'declined' };
    show(true, false, [memberOf(), inside()]);
    await askInside();
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Stock'));
    const box = screen.getByRole('checkbox');
    await userEvent.click(box);
    const wasChecked = box.getAttribute('aria-checked');
    act(() => {
      void desk.take({ name: 'sales', params: {}, isFresh: false }, open).catch(() => {});
    });
    await waitFor(() => expect(getQuestion).toHaveBeenCalledTimes(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByRole('dialog')).toHaveTextContent('Stock');
    expect(screen.getByRole('checkbox')).toHaveAttribute('aria-checked', wasChecked);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('dialog')).not.toHaveTextContent('Stock'));
  });

  it('opens three dialogs by itself at most, and one for all versions of an artifact', async () => {
    getQuestion.mockResolvedValue(asked);
    codes = { sales: 'declined' };
    const many = ['a1', 'a2', 'b1', 'c1', 'd1'].map((key) =>
      memberOf({
        key,
        desk: createDesk(),
        isInside: true,
        artifactId: key[0],
        version: Number(key[1]),
        title: `Title ${key}`,
      }),
    );
    show(true, false, many);
    const answers = many.map(async (member) => {
      const { answer } = await member.desk.take(
        { name: 'sales', params: {}, isFresh: false },
        open,
      );
      return answer.ok || answer.code;
    });
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const dialog = await screen.findByRole('dialog');
      seen.push(/Title (\w)\d/.exec(dialog.textContent ?? '')?.[1] ?? '');
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    }
    expect(await act(() => Promise.all(answers))).toEqual(many.map(() => 'declined'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(new Set(seen).size).toBe(3);

    /** The person can still open each of them. */
    await userEvent.click(button('Access'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Title d1' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Title d1');
    /** The way back is to where it was opened. */
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Title d1' })).toHaveFocus());
  });

  it('lists them all where access is taken back', async () => {
    show(true, false, [memberOf(), inside()]);
    await userEvent.click(button('Access'));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map(({ textContent }) => textContent)).toEqual(['Sales', 'Stock']);
    await userEvent.click(items[1]);
    await waitFor(() => expect(getQuestion).toHaveBeenLastCalledWith('two', 4));
  });
});
