let nextId = 0;
let pending: { id: number; text: string } | undefined;

/** Trust only a queued send registered by this running app, once. */
export function registerQueuedPrompt(text: string): number {
  pending = { id: ++nextId, text };
  window.addEventListener('popstate', revokeQueuedPrompt, { once: true });
  return pending.id;
}

export function consumeQueuedPrompt(id: unknown, text: string): boolean {
  if (!pending || pending.id !== id || pending.text !== text) return false;
  revokeQueuedPrompt();
  return true;
}

function revokeQueuedPrompt(): void {
  pending = undefined;
  window.removeEventListener('popstate', revokeQueuedPrompt);
}
