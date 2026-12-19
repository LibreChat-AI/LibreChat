import 'regenerator-runtime/runtime.js';
import '@testing-library/jest-dom/extend-expect.js';
import { TextEncoder, TextDecoder } from 'node:util';
import { vi } from 'vitest';

globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;

Object.defineProperty(window, 'ResizeObserver', {
  writable: true,
  value: vi.fn(function () {
    return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
  }),
});

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

const { i18nInitPromise } = await import('../../client/src/locales/i18n');
await i18nInitPromise;
