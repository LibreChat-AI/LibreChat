import browser from './browser';

let mockRecording = false;
const mockRecorderInit = jest.fn<void, unknown[]>(() => {
  mockRecording = true;
});
const mockRecorderDeinit = jest.fn(() => {
  mockRecording = false;
});
const mockRumInit = jest.fn();
const mockForceFlush = jest.fn(() => Promise.resolve());
jest.mock('@hyperdx/otel-web', () => ({
  __esModule: true,
  default: {
    _internalInit: (...args: unknown[]) => mockRumInit(...args),
    provider: { forceFlush: () => mockForceFlush() },
  },
}));
jest.mock('@hyperdx/otel-web-session-recorder', () => ({
  __esModule: true,
  default: {
    get inited() {
      return mockRecording;
    },
    init: (...args: unknown[]) => mockRecorderInit(...args),
    deinit: () => mockRecorderDeinit(),
  },
}));

const config = {
  apiKey: 'test-key',
  service: 'browser-test',
  url: '/api/rum',
  disableReplay: false,
  advancedNetworkCapture: false,
  consoleCapture: false,
  maskAllInputs: true,
  maskAllText: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRecording = false;
  document.querySelector('base')?.remove();
  history.replaceState({}, '', '/c/new');
});

it('installs URL-safe exporters and a pre-queue replay privacy plugin', () => {
  browser.init(config);
  expect(mockRumInit).toHaveBeenCalledWith(
    expect.objectContaining({ exporter: { factory: expect.any(Function) } }),
  );
  expect(mockRecorderInit).toHaveBeenCalledWith(
    expect.objectContaining({
      maskAllInputs: true,
      maskTextSelector: '*',
      recordCanvas: false,
      plugins: [expect.objectContaining({ eventProcessor: expect.any(Function) })],
    }),
  );
});

it('ends recording observers and restarts with a fresh snapshot rather than retaining auth-page mutations', () => {
  browser.init(config);
  browser.stopSessionRecorder();
  expect(mockRecorderDeinit).toHaveBeenCalledTimes(1);
  browser.resumeSessionRecorder();
  expect(mockRecorderInit).toHaveBeenCalledTimes(2);
  browser.resumeSessionRecorder();
  expect(mockRecorderInit).toHaveBeenCalledTimes(2);
});

it('never starts or resumes a recorder on an authentication screen', () => {
  browser.init(config);
  browser.stopSessionRecorder();
  history.replaceState({}, '', '/login/2fa?tempToken=fake-token');
  browser.resumeSessionRecorder();
  expect(mockRecorderInit).toHaveBeenCalledTimes(1);
  browser.init(config);
  expect(mockRecorderInit).toHaveBeenCalledTimes(1);
});

it.each(['/librechat/', '/librechat'])('recognizes the root login screen at %s', (pathname) => {
  const base = document.createElement('base');
  base.href = '/librechat/';
  document.head.append(base);
  history.replaceState({}, '', `${pathname}?tempToken=fake-token`);
  browser.init(config);
  expect(mockRecorderInit).not.toHaveBeenCalled();
});

it('fails closed until message redaction is confirmed off and protects spans started earlier', () => {
  browser.init(config);
  const factory = mockRumInit.mock.calls[0][0].exporter.factory;
  const exporter = factory({ url: '/api/rum/v1/traces', authHeader: 'key' });
  const exportSpans = jest.fn();
  const inner = (exporter as unknown as { exporter: { export: jest.Mock } }).exporter;
  inner.export = exportSpans;

  const makeSpan = (startMs: number) => ({
    name: 'HTTP POST',
    kind: 2,
    spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
    startTime: [Math.floor(startMs / 1000), (startMs % 1000) * 1_000_000] as [number, number],
    endTime: [Math.floor(startMs / 1000), (startMs % 1000) * 1_000_000] as [number, number],
    duration: [0, 0] as [number, number],
    ended: true,
    status: { code: 0 },
    attributes: {
      'http.url': 'https://librechat.example/api/agents/chat',
      'http.method': 'POST',
      'http.status_code': 200,
      'http.request.body': '{"text":"chat-body"}',
    },
    resource: { attributes: {} },
    instrumentationScope: { name: 'test' },
    events: [],
    links: [],
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  });

  const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  try {
    const before = 1_700_000_000_000 - 500;
    const sameMs = 1_700_000_000_000;
    const after = 1_700_000_000_000 + 500;
    exporter.export([makeSpan(before)], jest.fn());
    expect(exportSpans.mock.calls[0][0][0].attributes).not.toHaveProperty('http.request.body');

    browser.setWithholdMessageBodies(false);
    expect(mockForceFlush).toHaveBeenCalledTimes(1);

    exporter.export([makeSpan(before), makeSpan(sameMs), makeSpan(after)], jest.fn());
    expect(exportSpans.mock.calls[1][0][0].attributes).not.toHaveProperty('http.request.body');
    expect(exportSpans.mock.calls[1][0][1].attributes).not.toHaveProperty('http.request.body');
    expect(exportSpans.mock.calls[1][0][2].attributes['http.request.body']).toBe(
      '{"text":"chat-body"}',
    );

    browser.setWithholdMessageBodies(true);
    exporter.export([makeSpan(after)], jest.fn());
    expect(exportSpans.mock.calls[2][0][0].attributes).not.toHaveProperty('http.request.body');
  } finally {
    nowSpy.mockRestore();
  }
});
