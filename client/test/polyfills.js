require('regenerator-runtime/runtime');
const { TextEncoder, TextDecoder } = require('node:util');

if (typeof globalThis.TextEncoder === 'undefined') {
  globalThis.TextEncoder = TextEncoder;
}
if (typeof globalThis.TextDecoder === 'undefined') {
  globalThis.TextDecoder = TextDecoder;
}

/** jsdom lacks fetch primitives; react-router builds a Request per navigation and reads its fields */
if (typeof globalThis.Request === 'undefined') {
  globalThis.Request = class Request {
    constructor(url, init) {
      this.url = String(url);
      this.method = init?.method ?? 'GET';
      this.headers = init?.headers ?? {};
      this.signal = init?.signal;
    }
  };
}

/* jsdom has no layout, so it lacks these; Ariakit calls them when a popup opens. */
if (typeof window !== 'undefined') {
  window.Element.prototype.scrollIntoView ??= () => undefined;
  /* No answer, rather than `false`: the theme checks then fall back to their own patterns. */
  window.CSS ??= {};
  window.CSS.supports ??= () => undefined;
  const isShown = (element) =>
    element == null ||
    (window.getComputedStyle(element).display !== 'none' && isShown(element.parentElement));
  window.Element.prototype.checkVisibility ??= function () {
    return this.isConnected && isShown(this);
  };
}
