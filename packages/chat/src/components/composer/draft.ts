/** Text taken from the composer for a turn the server has not answered yet. */
export type SentDraft = {
  text: string;
  /** Ends the wait: a turn that was not taken puts its text back, unless other text has replaced
   *  it. Only the first call counts. */
  settle(accepted: boolean): void;
};

/** The composer's unsent text, held outside the field so it can outlive it. */
export type ComposerDraft = {
  getText(): string;
  setText(text: string): void;
  /** Calls `listener` after each change of the text; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Empties the field for a turn. */
  take(): SentDraft;
};

export type DraftBuffer = ComposerDraft & {
  /** Everything not accepted yet: what is in the field, else what was taken from it. */
  getUnsent(): string;
  /** Puts text still waiting for an answer back in the field. */
  release(): void;
  /** Replaces everything, as when another chat opens. */
  reset(text: string): void;
};

/** Holds a draft in memory. `onChange` runs after the unsent text may have changed. */
export function createDraft(onChange?: () => void): DraftBuffer {
  const listeners = new Set<() => void>();
  let text = '';
  let sent: SentDraft | undefined;
  const write = (next: string) => {
    const changed = next !== text;
    text = next;
    if (changed) {
      for (const listener of listeners) {
        listener();
      }
    }
    onChange?.();
  };
  return {
    getText: () => text,
    setText: write,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    take() {
      const taken: SentDraft = {
        text,
        settle(accepted) {
          if (sent !== taken) {
            return;
          }
          sent = undefined;
          write(!accepted && text === '' ? taken.text : text);
        },
      };
      sent = taken;
      write('');
      return taken;
    },
    getUnsent: () => text || (sent?.text ?? ''),
    release: () => sent?.settle(false),
    reset(next) {
      sent = undefined;
      write(next);
    },
  };
}
