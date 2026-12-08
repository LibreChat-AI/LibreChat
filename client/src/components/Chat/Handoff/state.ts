import { handoffId } from 'librechat-data-provider';
import { createTabIsolatedAtom } from '~/store/jotai-utils';

export type Saved = { id: string; outcome?: 'admitted' | 'copied' | 'denied' | 'refused' };

/** Persist the receipt handle, never the draft, target or transcript. Shares no state across tabs. */
export function handoffState(user: string, conversation: string) {
  const key = `session-handoff:${encodeURIComponent(user)}:${conversation}`;
  const receipt = createTabIsolatedAtom<Saved | null>(key, null, 'sessionStorage');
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

/** Receipt lookup errors cannot clear a pending confirmation. */
export function clearRefusedHandoff(key: string, id: string): boolean {
  const saved = readHandoff(key);
  if (saved?.id !== id || saved.outcome !== 'refused') return false;
  sessionStorage.removeItem(key);
  return true;
}
