declare global {
  interface Window {
    /** Defined in `index.html`: unregisters the service worker and reloads, guarded against loops. */
    __lcRecoverStaleAssets?: () => boolean;
    /** Set by `index.html` once a recovery reload is underway in this page. */
    __lcStaleAssetRecoveryPending?: boolean;
  }
}

export const CHUNK_LOAD_ERROR_NAME = 'ChunkLoadError';

const CHUNK_ERROR_MESSAGES = [
  'failed to fetch dynamically imported module',
  'importing a module script failed',
  'error loading dynamically imported module',
  'unable to preload css',
  'loading chunk',
  'loading css chunk',
];

const CHUNK_REFERENCE_MESSAGES: readonly RegExp[] = [
  /^[\w$]+ is not defined$/,
  /^Can't find variable: [\w$]+$/,
  /^(?:Cannot access '[\w$]+'|can't access lexical declaration ['`][\w$]+['`]) before initialization\.?$/,
  /^Cannot access uninitialized variable\.?$/,
];

type ErrorShape = {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  cause?: unknown;
};

/**
 * A code-split module that could not be loaded. Thrown when Vite's preload helper resolves a
 * dynamic import to `undefined` after the stale-asset recovery claimed the failure, so the
 * error boundary sees a recognizable chunk failure instead of a `TypeError` from `module.default`.
 */
export class ChunkLoadError extends Error {
  constructor(message = 'Failed to load a code-split module') {
    super(message);
    this.name = CHUNK_LOAD_ERROR_NAME;
  }
}

function getAssetsBase(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  const base = (typeof document !== 'undefined' && document.baseURI) || window.location?.href || '';
  if (!base) {
    return '';
  }
  try {
    return new URL('./assets/', base).href;
  } catch {
    return '';
  }
}

function isAppChunkUrl(rawUrl: string): boolean {
  if (!rawUrl) {
    return false;
  }
  const assetsBase = getAssetsBase();
  if (!assetsBase) {
    return false;
  }
  try {
    const base =
      (typeof document !== 'undefined' && document.baseURI) || window.location?.href || '';
    const resolved = new URL(rawUrl, base);
    const clean = resolved.origin + resolved.pathname;
    return (
      clean.startsWith(assetsBase) &&
      /\.js$/i.test(resolved.pathname) &&
      !/\/assets\/rum[.-][^/]+\.js$/i.test(resolved.pathname)
    );
  } catch {
    return false;
  }
}

function firstStackFrameUrl(stack: unknown): string {
  if (typeof stack !== 'string') {
    return '';
  }
  for (const raw of stack.split('\n')) {
    const line = raw.trim();
    if (!line || /^(?:Uncaught\s+)?ReferenceError\b/.test(line)) {
      continue;
    }
    const match = /(?:^|\(|@|\s)((?:https?:\/\/|\/)[^\s()]+?)(?::\d+){1,2}\)?$/i.exec(line);
    return match ? match[1] : '';
  }
  return '';
}

function matchesReferenceError(error: ErrorShape): boolean {
  if (error.name !== 'ReferenceError' || typeof error.message !== 'string') {
    return false;
  }
  if (!isAppChunkUrl(firstStackFrameUrl(error.stack))) {
    return false;
  }
  const message = error.message.trim();
  return CHUNK_REFERENCE_MESSAGES.some((pattern) => pattern.test(message));
}

function isChunkReferenceError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const shape: ErrorShape = error;
  if (matchesReferenceError(shape)) {
    return true;
  }
  return (
    typeof shape.cause === 'object' && shape.cause !== null && matchesReferenceError(shape.cause)
  );
}

function matchesChunkError(error: ErrorShape): boolean {
  if (error.name === CHUNK_LOAD_ERROR_NAME || matchesReferenceError(error)) {
    return true;
  }
  if (typeof error.message !== 'string') {
    return false;
  }
  const message = error.message.toLowerCase();
  return CHUNK_ERROR_MESSAGES.some((pattern) => message.includes(pattern));
}

/** True for dynamic-import, chunk, CSS-preload and stale-chunk ReferenceError failures, including one wrapped as `cause`. */
export function isChunkLoadError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const shape: ErrorShape = error;
  if (matchesChunkError(shape)) {
    return true;
  }
  return typeof shape.cause === 'object' && shape.cause !== null && matchesChunkError(shape.cause);
}

export function isStaleAssetRecoveryPending(): boolean {
  return typeof window !== 'undefined' && window.__lcStaleAssetRecoveryPending === true;
}

const outcomes = new WeakMap<object, boolean>();

function recordChunkReference(error: unknown): void {
  if (!isChunkReferenceError(error)) {
    return;
  }
  try {
    window.__lcRumPush?.('chunk-reference-error');
  } catch {
    /* Diagnostics must never block recovery. */
  }
}

function startRecovery(error?: unknown): boolean {
  try {
    if (typeof window.__lcRecoverStaleAssets !== 'function') {
      return false;
    }
    recordChunkReference(error);
    return window.__lcRecoverStaleAssets() === true;
  } catch {
    return false;
  }
}

/**
 * Asks the page-level recovery to reload onto the current build. Returns `false` when its loop
 * guard declines (a recovery already ran moments ago), so callers fall back to the error UI.
 * The outcome is cached per error so re-renders and strict-mode effects ask only once.
 */
export function requestStaleAssetRecovery(error?: unknown): boolean {
  const key = typeof error === 'object' && error !== null ? error : undefined;
  const cached = key ? outcomes.get(key) : undefined;
  if (cached != null) {
    return cached;
  }
  const started = isStaleAssetRecoveryPending() || startRecovery(error);
  if (key) {
    outcomes.set(key, started);
  }
  return started;
}
