import { resolve } from 'path';
import { readFileSync } from 'fs';

const RECOVERY_KEY = 'lc-asset-recovery-at';

function recoveryScript(): string {
  const html = readFileSync(resolve(__dirname, '../../../../index.html'), 'utf8');
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  const script = scripts.find((candidate) => candidate.includes(RECOVERY_KEY));
  if (!script) {
    throw new Error('Stale-asset recovery script not found in index.html');
  }
  return script;
}

type RecoveryEvent = {
  target?: unknown;
  message?: string;
  filename?: string;
  error?: unknown;
  reason?: unknown;
};
type RecoveryListener = (event: RecoveryEvent) => void;
type RecoveryHarness = {
  fakeWindow: {
    __lcRumQueue?: Array<{ type: string }>;
    location: { reload: jest.Mock; href: string };
  };
  listeners: Record<string, RecoveryListener>;
};

function createRecoveryHarness(): RecoveryHarness {
  const listeners: Record<string, RecoveryListener> = {};
  const values = new Map<string, string>();
  const fakeSessionStorage = {
    getItem: jest.fn((key: string) => values.get(key) ?? null),
    setItem: jest.fn((key: string, value: string) => {
      values.set(key, String(value));
    }),
  };
  const fakeWindow = {
    __lcRumQueue: [] as Array<{ type: string }>,
    location: { reload: jest.fn(), href: 'http://localhost/' },
    addEventListener: jest.fn((type: string, listener: RecoveryListener) => {
      listeners[type] = listener;
    }),
  };
  const fakeDocument = {
    baseURI: 'http://localhost/',
    visibilityState: 'visible',
    querySelectorAll: () => [],
  };

  new Function(
    'window',
    'sessionStorage',
    'document',
    'navigator',
    'performance',
    'URL',
    'Promise',
    recoveryScript(),
  )(fakeWindow, fakeSessionStorage, fakeDocument, {}, { now: () => 1 }, URL, Promise);

  return { fakeWindow, listeners };
}

describe('index.html runtime chunk recovery', () => {
  it.each([
    ['Chrome/Firefox', 'Spinner is not defined'],
    ['Safari', "Can't find variable: Spinner"],
    ['Chrome TDZ', "Cannot access 'Spinner' before initialization"],
    ['Firefox TDZ', "can't access lexical declaration 'Spinner' before initialization"],
    ['Safari TDZ', 'Cannot access uninitialized variable.'],
  ])('recovers from a %s reference error', (_browser, message) => {
    const { fakeWindow, listeners } = createRecoveryHarness();

    listeners.error({
      target: fakeWindow,
      message: `Uncaught ReferenceError: ${message}`,
      filename: 'http://localhost/assets/Panel-Ab12.js',
      error: new ReferenceError(message),
    });

    expect(fakeWindow.location.reload).toHaveBeenCalledTimes(1);
    expect(fakeWindow.__lcRumQueue?.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'chunk-reference-error',
        'stale-asset-recovery-start',
        'stale-asset-recovery-reload',
      ]),
    );
  });

  it('recovers from an ErrorEvent without an error object when the message carries ReferenceError', () => {
    const { fakeWindow, listeners } = createRecoveryHarness();

    listeners.error({
      target: fakeWindow,
      message: 'Uncaught ReferenceError: Spinner is not defined',
    });

    expect(fakeWindow.location.reload).toHaveBeenCalledTimes(1);
    expect(fakeWindow.__lcRumQueue?.map((event) => event.type)).toContain('chunk-reference-error');
  });

  it.each([
    ['Error object', new ReferenceError('Spinner is not defined')],
    ['ReferenceError string reason', 'ReferenceError: Spinner is not defined'],
  ])('recovers from a reference error surfaced as an unhandled rejection (%s)', (_kind, reason) => {
    const { fakeWindow, listeners } = createRecoveryHarness();

    listeners.unhandledrejection({ reason });

    expect(fakeWindow.location.reload).toHaveBeenCalledTimes(1);
    expect(fakeWindow.__lcRumQueue?.map((event) => event.type)).toContain('chunk-reference-error');
  });

  it.each([
    [
      'non-ReferenceError with matching text',
      {
        message: 'Model is not defined',
        error: new Error('Model is not defined'),
      },
    ],
    [
      'TypeError mentioning initialization',
      {
        message: "Cannot access 'Spinner' before initialization",
        error: new TypeError("Cannot access 'Spinner' before initialization"),
      },
    ],
    [
      'browser extension filename',
      {
        message: 'Uncaught ReferenceError: extVar is not defined',
        filename: 'chrome-extension://abcdef/content.js',
        error: new ReferenceError('extVar is not defined'),
      },
    ],
    [
      'browser extension stack frame',
      {
        message: 'Uncaught ReferenceError: extVar is not defined',
        error: Object.assign(new ReferenceError('extVar is not defined'), {
          stack:
            'ReferenceError: extVar is not defined\n    at run (moz-extension://abcdef/content.js:4:2)',
        }),
      },
    ],
    [
      'plain TypeError',
      {
        message: "Cannot read properties of undefined (reading 'default')",
        error: new TypeError("Cannot read properties of undefined (reading 'default')"),
      },
    ],
  ])('ignores unrelated or extension error events (%s)', (_kind, event) => {
    const { fakeWindow, listeners } = createRecoveryHarness();

    listeners.error({ target: fakeWindow, ...event });

    expect(fakeWindow.location.reload).not.toHaveBeenCalled();
    expect(fakeWindow.__lcRumQueue?.map((item) => item.type)).not.toContain(
      'chunk-reference-error',
    );
  });

  it('ignores non-ReferenceError rejections while preserving dynamic-import recovery', () => {
    const plainString = createRecoveryHarness();
    plainString.listeners.unhandledrejection({ reason: 'Spinner is not defined' });
    expect(plainString.fakeWindow.location.reload).not.toHaveBeenCalled();

    const plainError = createRecoveryHarness();
    plainError.listeners.unhandledrejection({ reason: new Error('Model is not defined') });
    expect(plainError.fakeWindow.location.reload).not.toHaveBeenCalled();

    const extensionRejection = createRecoveryHarness();
    extensionRejection.listeners.unhandledrejection({
      reason: Object.assign(new ReferenceError('extVar is not defined'), {
        stack: 'run@safari-web-extension://abcdef/content.js:1:2',
      }),
    });
    expect(extensionRejection.fakeWindow.location.reload).not.toHaveBeenCalled();

    const dynamicImport = createRecoveryHarness();
    dynamicImport.listeners.unhandledrejection({
      reason: new TypeError('Failed to fetch dynamically imported module: /assets/a.js'),
    });
    expect(dynamicImport.fakeWindow.location.reload).toHaveBeenCalledTimes(1);
    expect(dynamicImport.fakeWindow.__lcRumQueue?.map((event) => event.type)).toContain(
      'dynamic-import-error',
    );
  });
});
