import { isLogoutPending, markLogoutPending, clearLogoutPending } from '../logout';

/** Makes every `localStorage` access throw, as a browser that blocks site data does. */
const blockStorage = (): (() => void) => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get: () => {
      throw new Error('SecurityError');
    },
  });
  return () => {
    if (descriptor) {
      Object.defineProperty(window, 'localStorage', descriptor);
    }
  };
};

describe('logout pending mark', () => {
  afterEach(() => {
    clearLogoutPending();
    document.cookie = 'session_hint=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  });

  it('holds while the browser keeps the hint it had when the logout failed', () => {
    document.cookie = `session_hint=${encodeURIComponent('1900000000000~:user-1')}; path=/`;
    markLogoutPending();

    expect(isLogoutPending()).toBe(true);
  });

  it('ends when a later sign-in set a new hint', () => {
    markLogoutPending();
    document.cookie = `session_hint=${encodeURIComponent('1900000000000~:user-2')}; path=/`;

    expect(isLogoutPending()).toBe(false);
    document.cookie = 'session_hint=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
    expect(isLogoutPending()).toBe(false);
  });

  it('reports no pending logout and does not throw when storage is blocked', () => {
    const restore = blockStorage();
    try {
      expect(() => markLogoutPending()).not.toThrow();
      expect(isLogoutPending()).toBe(false);
      expect(() => clearLogoutPending()).not.toThrow();
    } finally {
      restore();
    }
  });
});
