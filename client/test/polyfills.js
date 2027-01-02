require('regenerator-runtime/runtime');
const { TextEncoder, TextDecoder } = require('node:util');
const { TransformStream } = require('node:stream/web');

/** Tests assert en-US formatted strings; pin the default Intl locale so the host OS locale cannot change them. */
const DEFAULT_TEST_LOCALE = 'en-US';
for (const name of ['NumberFormat', 'DateTimeFormat']) {
  const Formatter = Intl[name];
  function LocalePinnedFormatter(locales, options) {
    return new Formatter(locales ?? DEFAULT_TEST_LOCALE, options);
  }
  LocalePinnedFormatter.prototype = Formatter.prototype;
  LocalePinnedFormatter.supportedLocalesOf = Formatter.supportedLocalesOf;
  Intl[name] = LocalePinnedFormatter;
}
const numberToLocaleString = Number.prototype.toLocaleString;
Number.prototype.toLocaleString = function (locales, options) {
  return numberToLocaleString.call(this, locales ?? DEFAULT_TEST_LOCALE, options);
};
for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
  const original = Date.prototype[name];
  Date.prototype[name] = function (locales, options) {
    return original.call(this, locales ?? DEFAULT_TEST_LOCALE, options);
  };
}

if (typeof globalThis.TextEncoder === 'undefined') {
  globalThis.TextEncoder = TextEncoder;
}
if (typeof globalThis.TextDecoder === 'undefined') {
  globalThis.TextDecoder = TextDecoder;
}
/** jsdom lacks the web streams, and the MCP client library extends this one when it loads. */
globalThis.TransformStream ??= TransformStream;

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
