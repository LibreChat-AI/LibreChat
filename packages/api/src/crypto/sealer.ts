import { createHmac } from 'node:crypto';

/** Keeps credentials unreadable in a store that several processes share. */
export interface Sealer {
  seal(text: string): Promise<string>;
  /** Rejects for what was sealed with another key. */
  open(sealed: string): Promise<string>;
  /** Stands for `text`: the same at every start and on every replica, another one for each purpose. */
  mark(purpose: string, text: string): string;
}

interface SealerOptions {
  /** Only the process that opens stored credentials has it. */
  key?: string;
  encrypt: (text: string) => Promise<string>;
  decrypt: (sealed: string) => Promise<string>;
}

/** What a process can seal and open with. There is none without the key. */
export function createSealer({ key, encrypt, decrypt }: SealerOptions): Sealer | undefined {
  if (!key) return undefined;
  return {
    seal: encrypt,
    open: decrypt,
    mark(purpose, text) {
      const own = createHmac('sha256', key).update(purpose).digest();
      return createHmac('sha256', own).update(text).digest('base64url');
    },
  };
}
