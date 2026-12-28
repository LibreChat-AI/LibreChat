/**
 * @jest-environment @happy-dom/jest-environment
 */
import axios from 'axios';

const mockAdapter = jest.fn();
let originalAdapter: typeof axios.defaults.adapter;
let baseElement: HTMLBaseElement;
let originalProcessBrowser: boolean | undefined;
let request: typeof import('../src/request').default;
let endpoints: typeof import('../src/api-endpoints');

beforeAll(async () => {
  originalAdapter = axios.defaults.adapter;
  axios.defaults.adapter = mockAdapter;

  baseElement = document.createElement('base');
  baseElement.setAttribute('href', '/sub/');
  document.head.appendChild(baseElement);

  const proc = process as typeof process & { browser?: boolean };
  originalProcessBrowser = proc.browser;
  proc.browser = true;

  endpoints = await import('../src/api-endpoints');
  request = (await import('../src/request')).default;
});

beforeEach(() => {
  mockAdapter.mockReset();
  mockAdapter.mockImplementation(async (config) => ({
    data: 'ok',
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  }));
});

afterAll(() => {
  axios.defaults.adapter = originalAdapter;
  document.head.removeChild(baseElement);

  const proc = process as typeof process & { browser?: boolean };
  if (originalProcessBrowser === undefined) {
    delete proc.browser;
  } else {
    proc.browser = originalProcessBrowser;
  }
});

const requestedUrl = () => mockAdapter.mock.calls[0][0].url;

describe('axios request URL resolution under subdirectory deployment (/sub)', () => {
  it('prefixes root-relative URLs such as stored attachment paths', async () => {
    await request.getResponse('/api/files/download/user/file-id');
    expect(requestedUrl()).toBe('/sub/api/files/download/user/file-id');
  });

  it('leaves URLs built with apiBaseUrl() unchanged', async () => {
    await request.get(endpoints.user());
    expect(endpoints.user().startsWith('/sub/')).toBe(true);
    expect(requestedUrl()).toBe(endpoints.user());
  });

  it.each(['https://example.com/api/x', '//cdn.example.com/x', 'api/relative'])(
    'leaves %s unchanged',
    async (url) => {
      await request.get(url);
      expect(requestedUrl()).toBe(url);
    },
  );
});

describe('authenticatedFetch URL resolution under subdirectory deployment (/sub)', () => {
  it('prefixes root-relative URLs and leaves prefixed ones unchanged', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      await request.authenticatedFetch('/api/files/speech/tts');
      await request.authenticatedFetch('/sub/api/files/speech/tts');
    } finally {
      global.fetch = originalFetch;
    }
    expect(fetchMock.mock.calls[0][0]).toBe('/sub/api/files/speech/tts');
    expect(fetchMock.mock.calls[1][0]).toBe('/sub/api/files/speech/tts');
  });
});
