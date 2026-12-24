import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TLiveCode, TLiveQuestion } from 'librechat-data-provider';
import type { BrowserAnswer } from '../browser';
import type { Desk } from '../desk';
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

function show(isOn = true, isHidden = false) {
  const client = new QueryClient();
  const element = (
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <Live
          desk={desk}
          live={live}
          version={1}
          title="Sales"
          artifactId="one"
          isHidden={isHidden}
          onReload={onReload}
          origin="https://artifacts.example.com"
        />
      </QueryClientProvider>
    </RecoilRoot>
  );
  mockStartup = isOn ? { exhibitsLive: { cacheSeconds: 60, minRefreshSeconds: 60 } } : {};
  return render(element);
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
