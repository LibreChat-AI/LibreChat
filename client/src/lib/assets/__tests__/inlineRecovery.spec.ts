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
    __lcRumQueue?: Array<{ type: string; attributes?: Record<string, unknown> }>;
    location: { reload: jest.Mock; href: string };
  };
  fakeSessionStorage: {
    getItem: jest.Mock;
    setItem: jest.Mock;
  };
  listeners: Record<string, RecoveryListener>;
};

function createRecoveryHarness(baseURI = 'http://localhost/'): RecoveryHarness {
  const listeners: Record<string, RecoveryListener> = {};
  const values = new Map<string, string>();
  const fakeSessionStorage = {
    getItem: jest.fn((key: string) => values.get(key) ?? null),
    setItem: jest.fn((key: string, value: string) => {
      values.set(key, String(value));
    }),
  };
  const fakeWindow = {
    __lcRumQueue: [] as Array<{ type: string; attributes?: Record<string, unknown> }>,
    location: { reload: jest.fn(), href: baseURI },
    addEventListener: jest.fn((type: string, listener: RecoveryListener) => {
      listeners[type] = listener;
    }),
  };
  const fakeDocument = {
    baseURI,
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

  return { fakeWindow, fakeSessionStorage, listeners };
}

function scriptTarget(src: string, attributes: Record<string, string> = {}) {
  return {
    tagName: 'SCRIPT',
    src,
    getAttribute: (name: string) => attributes[name] ?? null,
  };
}

function preloadTarget(href: string, rel = 'modulepreload') {
  return {
    tagName: 'LINK',
    rel,
    href,
    getAttribute: () => null,
  };
}

function chunkReferenceError(
  message: string,
  stack = `ReferenceError: ${message}\n    at Panel (http://localhost/assets/Panel.Ab12.js:1:42)`,
): ReferenceError {
  return Object.assign(new ReferenceError(message), { stack });
}

describe('index.html runtime chunk recovery', () => {
  it.each([
    ['Chrome/Firefox', 'Spinner is not defined'],
    ['Safari', "Can't find variable: Spinner"],
    ['Chrome TDZ', "Cannot access 'Spinner' before initialization"],
    ['Firefox TDZ', "can't access lexical declaration 'Spinner' before initialization"],
    ['Safari TDZ', 'Cannot access uninitialized variable.'],
  ])('recovers from a %s reference error in an app chunk', (_browser, message) => {
    const { fakeWindow, listeners } = createRecoveryHarness();

    listeners.error({
      target: fakeWindow,
      message: `Uncaught ReferenceError: ${message}`,
      filename: 'http://localhost/assets/Panel.Ab12.js',
      error: chunkReferenceError(message),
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

  it('recovers from an ErrorEvent without an error object when filename is an app chunk', () => {
    const { fakeWindow, listeners } = createRecoveryHarness('http://localhost/librechat/');

    listeners.error({
      target: fakeWindow,
      message: 'Uncaught ReferenceError: Spinner is not defined',
      filename: 'http://localhost/librechat/assets/Panel.Ab12.js',
    });

    expect(fakeWindow.location.reload).toHaveBeenCalledTimes(1);
    expect(fakeWindow.__lcRumQueue?.map((event) => event.type)).toContain('chunk-reference-error');
  });

  it.each([
    [
      'V8 stack',
      chunkReferenceError(
        'Spinner is not defined',
        'ReferenceError: Spinner is not defined\n    at http://localhost/assets/Panel.Ab12.js:1:15',
      ),
    ],
    [
      'Gecko/WebKit stack',
      chunkReferenceError(
        "Can't find variable: Spinner",
        'module code@http://localhost/assets/Panel.Ab12.js:1:15',
      ),
    ],
  ])(
    'recovers from a chunk reference error surfaced as an unhandled rejection (%s)',
    (_kind, reason) => {
      const { fakeWindow, listeners } = createRecoveryHarness();

      listeners.unhandledrejection({ reason });

      expect(fakeWindow.location.reload).toHaveBeenCalledTimes(1);
      expect(fakeWindow.__lcRumQueue?.map((event) => event.type)).toContain(
        'chunk-reference-error',
      );
    },
  );

  it.each([
    [
      'non-ReferenceError with matching text',
      {
        message: 'Model is not defined',
        filename: 'http://localhost/assets/Panel.Ab12.js',
        error: new Error('Model is not defined'),
      },
    ],
    [
      'TypeError mentioning initialization',
      {
        message: "Cannot access 'Spinner' before initialization",
        filename: 'http://localhost/assets/Panel.Ab12.js',
        error: new TypeError("Cannot access 'Spinner' before initialization"),
      },
    ],
    [
      'third-party script filename',
      {
        message: 'Uncaught ReferenceError: widget is not defined',
        filename: 'https://cdn.thirdparty.example/widget.js',
        error: chunkReferenceError(
          'widget is not defined',
          'ReferenceError: widget is not defined\n    at init (https://cdn.thirdparty.example/widget.js:10:2)',
        ),
      },
    ],
    [
      'browser extension filename',
      {
        message: 'Uncaught ReferenceError: extVar is not defined',
        filename: 'chrome-extension://abcdef/content.js',
        error: chunkReferenceError(
          'extVar is not defined',
          'ReferenceError: extVar is not defined\n    at run (chrome-extension://abcdef/content.js:4:2)',
        ),
      },
    ],
    [
      'optional RUM bootstrap chunk',
      {
        message: 'Uncaught ReferenceError: rumVar is not defined',
        filename: 'http://localhost/assets/rum.Ab12.js',
        error: chunkReferenceError(
          'rumVar is not defined',
          'ReferenceError: rumVar is not defined\n    at init (http://localhost/assets/rum.Ab12.js:1:12)',
        ),
      },
    ],
    [
      'inline page script without asset URL',
      {
        message: 'Uncaught ReferenceError: inlineVar is not defined',
        filename: 'http://localhost/c/new',
        error: chunkReferenceError(
          'inlineVar is not defined',
          'ReferenceError: inlineVar is not defined\n    at http://localhost/c/new:12:4',
        ),
      },
    ],
    [
      'missing filename and non-asset stack',
      {
        message: 'Uncaught ReferenceError: consoleVar is not defined',
        error: chunkReferenceError(
          'consoleVar is not defined',
          'ReferenceError: consoleVar is not defined\n    at <anonymous>:1:1',
        ),
      },
    ],
    [
      'plain TypeError',
      {
        message: "Cannot read properties of undefined (reading 'default')",
        filename: 'http://localhost/assets/Panel.Ab12.js',
        error: new TypeError("Cannot read properties of undefined (reading 'default')"),
      },
    ],
  ])('ignores non-chunk, third-party, or unrelated error events (%s)', (_kind, event) => {
    const { fakeWindow, listeners } = createRecoveryHarness();

    listeners.error({ target: fakeWindow, ...event });

    expect(fakeWindow.location.reload).not.toHaveBeenCalled();
    expect(fakeWindow.__lcRumQueue?.map((item) => item.type)).not.toContain(
      'chunk-reference-error',
    );
  });

  it('ignores non-chunk rejections while preserving dynamic-import recovery', () => {
    const plainString = createRecoveryHarness();
    plainString.listeners.unhandledrejection({ reason: 'ReferenceError: Spinner is not defined' });
    expect(plainString.fakeWindow.location.reload).not.toHaveBeenCalled();

    const plainError = createRecoveryHarness();
    plainError.listeners.unhandledrejection({ reason: new Error('Model is not defined') });
    expect(plainError.fakeWindow.location.reload).not.toHaveBeenCalled();

    const thirdPartyRejection = createRecoveryHarness();
    thirdPartyRejection.listeners.unhandledrejection({
      reason: chunkReferenceError(
        'widget is not defined',
        'init@https://cdn.thirdparty.example/widget.js:1:2',
      ),
    });
    expect(thirdPartyRejection.fakeWindow.location.reload).not.toHaveBeenCalled();

    const extensionRejection = createRecoveryHarness();
    extensionRejection.listeners.unhandledrejection({
      reason: chunkReferenceError(
        'extVar is not defined',
        'run@safari-web-extension://abcdef/content.js:1:2',
      ),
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

describe('index.html script load recovery', () => {
  it.each([
    ['root app entry', 'http://localhost/', 'http://localhost/assets/index.Ab12.js'],
    [
      'subpath app entry',
      'http://localhost/librechat/',
      'http://localhost/librechat/assets/index.Ab12.js',
    ],
    ['relative app chunk', 'http://localhost/', './assets/Panel.Ab12.js'],
    [
      'app chunk with query string',
      'http://localhost/',
      'http://localhost/assets/index.Ab12.js?v=2',
    ],
  ])('recovers when an app build script fails to load (%s)', (_kind, baseURI, src) => {
    const { fakeWindow, fakeSessionStorage, listeners } = createRecoveryHarness(baseURI);

    listeners.error({ target: scriptTarget(src) });

    expect(fakeWindow.location.reload).toHaveBeenCalledTimes(1);
    expect(fakeSessionStorage.getItem(RECOVERY_KEY)).not.toBeNull();
    expect(fakeWindow.__lcRumQueue?.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'asset-load-error',
        'stale-asset-recovery-start',
        'stale-asset-recovery-reload',
      ]),
    );
  });

  it.each([
    [
      'cross-origin extension script',
      'http://localhost/',
      'https://static.hsappstatic.net/walkthrough-demo-chrome-extension/static-1.10159/framer-motion-animation-features.js',
    ],
    [
      'cross-origin script using /assets/ path',
      'http://localhost/',
      'https://cdn.thirdparty.example/assets/index.Ab12.js',
    ],
    ['Chrome extension script', 'http://localhost/', 'chrome-extension://abcdef/content.js'],
    ['Firefox extension script', 'http://localhost/', 'moz-extension://abcdef/content.js'],
    ['Safari extension script', 'http://localhost/', 'safari-web-extension://abcdef/content.js'],
    ['same-origin script outside assets/', 'http://localhost/', 'http://localhost/registerSW.js'],
    [
      'same-origin sibling path prefix',
      'http://localhost/',
      'http://localhost/assets-other/widget.js',
    ],
    [
      'same-origin path traversal outside assets/',
      'http://localhost/',
      'http://localhost/assets/../external.js',
    ],
    [
      'same-origin script outside subpath base',
      'http://localhost/librechat/',
      'http://localhost/assets/other.js',
    ],
    ['optional RUM chunk', 'http://localhost/', 'http://localhost/assets/rum.Ab12.js'],
    ['non-JS file in assets/', 'http://localhost/', 'http://localhost/assets/style.Ab12.css'],
    ['data URL script', 'http://localhost/', 'data:text/javascript,void(0)'],
    ['blob URL script', 'http://localhost/', 'blob:http://localhost/assets/chunk.js'],
  ])(
    'records diagnostics without reloading for non-app script failures (%s)',
    (_kind, baseURI, src) => {
      const { fakeWindow, fakeSessionStorage, listeners } = createRecoveryHarness(baseURI);

      listeners.error({ target: scriptTarget(src) });

      expect(fakeWindow.location.reload).not.toHaveBeenCalled();
      expect(fakeSessionStorage.getItem(RECOVERY_KEY)).toBeNull();
      expect(fakeWindow.__lcRumQueue).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'asset-load-error',
            attributes: expect.objectContaining({
              tagName: 'SCRIPT',
              assetUrl: src,
              optional: false,
            }),
          }),
        ]),
      );
    },
  );

  it('does not reload for the optional RUM bootstrap script or preload links', () => {
    const rumHarness = createRecoveryHarness();
    rumHarness.listeners.error({
      target: scriptTarget('http://localhost/assets/bootstrap-entry.Ab12.js', {
        'data-lc-rum-bootstrap': 'true',
      }),
    });
    expect(rumHarness.fakeWindow.location.reload).not.toHaveBeenCalled();
    expect(rumHarness.fakeSessionStorage.getItem(RECOVERY_KEY)).toBeNull();
    expect(rumHarness.fakeWindow.__lcRumQueue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'asset-load-error',
          attributes: expect.objectContaining({
            tagName: 'SCRIPT',
            optional: true,
          }),
        }),
      ]),
    );

    const preloadHarness = createRecoveryHarness();
    preloadHarness.listeners.error({
      target: preloadTarget('http://localhost/assets/Panel.Ab12.js'),
    });
    expect(preloadHarness.fakeWindow.location.reload).not.toHaveBeenCalled();
    expect(preloadHarness.fakeSessionStorage.getItem(RECOVERY_KEY)).toBeNull();
    expect(preloadHarness.fakeWindow.__lcRumQueue?.map((event) => event.type)).toEqual([
      'asset-load-error',
    ]);
  });

  it('preserves the recovery budget after a blocked extension script so a later app chunk failure still reloads', () => {
    const { fakeWindow, fakeSessionStorage, listeners } = createRecoveryHarness();

    listeners.error({
      target: scriptTarget('https://static.hsappstatic.net/extension/features.js'),
    });
    expect(fakeWindow.location.reload).not.toHaveBeenCalled();
    expect(fakeSessionStorage.getItem(RECOVERY_KEY)).toBeNull();

    listeners.error({
      target: scriptTarget('http://localhost/assets/index.Ab12.js'),
    });
    expect(fakeWindow.location.reload).toHaveBeenCalledTimes(1);
    expect(fakeSessionStorage.getItem(RECOVERY_KEY)).not.toBeNull();
  });
});
