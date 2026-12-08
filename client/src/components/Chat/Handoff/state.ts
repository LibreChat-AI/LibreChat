import { handoffId } from 'librechat-data-provider';
import { atomWithStorage, createJSONStorage } from 'jotai/utils';

export type Saved = { id: string; outcome?: 'admitted' | 'copied' | 'denied' };

/** Persist the receipt handle, never the draft, target or transcript. Shares no state across tabs. */
export function handoffState(user: string, conversation: string) {
  const storage = createJSONStorage<Saved | null>(() => sessionStorage);
  const key = `session-handoff:${encodeURIComponent(user)}:${conversation}`;
  const receipt = atomWithStorage(key, null, storage, { getOnInit: true });
  return { receipt, key };
}

export function readHandoff(key: string): Saved | null {
  const raw = sessionStorage.getItem(key);
  if (raw == null) return null;
  const parsed: Saved | null = JSON.parse(raw);
  if (parsed == null) return null;
  if (!handoffId.safeParse(parsed.id).success) throw new Error('Invalid handoff receipt');
  return parsed;
}
