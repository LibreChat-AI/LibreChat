let nextId = 0;
let pending: { id: number; text: string } | undefined;

/** Trust only a queued send registered by this running app, once. */
export function registerQueuedPrompt(text: string): number {
  pending = { id: ++nextId, text };
  return pending.id;
}

export function consumeQueuedPrompt(id: unknown, text: string): boolean {
  if (!pending || pending.id !== id || pending.text !== text) return false;
  pending = undefined;
  return true;
}
