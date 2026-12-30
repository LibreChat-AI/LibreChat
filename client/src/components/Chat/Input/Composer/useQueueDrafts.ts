import { useEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { queuedMessagesByConvoId } from '@librechat/chat/react';
import type { QueuedMessage } from '@librechat/chat';
import { PRODUCT_SESSION_END_EVENT } from '~/utils/productSession';
import { getStorageSession } from '~/utils/localStorage';
import { useAuthContext } from '~/hooks/AuthContext';

const QUEUE_EDITS_PREFIX = 'queue-edits:';
let sessionEndBound = false;

function storageKey(owner: string, queueKey: string, session: string): string {
  return QUEUE_EDITS_PREFIX + JSON.stringify([owner, queueKey, session]);
}

function clearQueueDraftStorage(): void {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(QUEUE_EDITS_PREFIX)) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore blocked sessionStorage.
  }
}

function pruneForeignQueueDrafts(owner: string, session: string): void {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(QUEUE_EDITS_PREFIX)) {
        continue;
      }
      let keep = false;
      try {
        const parsed = JSON.parse(key.slice(QUEUE_EDITS_PREFIX.length));
        keep =
          Array.isArray(parsed) &&
          parsed.length === 3 &&
          parsed[0] === owner &&
          parsed[2] === session;
      } catch {
        keep = false;
      }
      if (!keep) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore blocked sessionStorage.
  }
}

function bindSessionEndCleanup(): void {
  if (sessionEndBound || typeof window === 'undefined') {
    return;
  }
  sessionEndBound = true;
  window.addEventListener(PRODUCT_SESSION_END_EVENT, clearQueueDraftStorage);
}

/** Only the words of a local edit survive reloading this tab. Never restore delivery
 * authority, a server receipt, or an instruction to submit on a later run end. */
function read(key: string): QueuedMessage[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.flatMap((row): QueuedMessage[] => {
      if (typeof row?.id !== 'string' || typeof row.text !== 'string' || !row.text.trim())
        return [];
      return [
        {
          id: row.id,
          text: row.text,
          createdAt: Date.now(),
          ...(typeof row.draft === 'string' && { draft: row.draft }),
          edited: true,
          needsExplicitSend: true,
          heldByUser: true,
        },
      ];
    });
  } catch {
    return [];
  }
}

const isLocalEdit = (row: QueuedMessage): boolean =>
  !row.server && (row.draft != null || row.edited === true);

export default function useQueueDrafts(queueKey: string, enabled: boolean) {
  const { user } = useAuthContext();
  const owner = user?.id;
  const store = useStore();
  const hadOwnerRef = useRef(false);

  useEffect(() => {
    bindSessionEndCleanup();
    if (!owner) {
      if (hadOwnerRef.current) {
        hadOwnerRef.current = false;
        clearQueueDraftStorage();
      }
      return;
    }
    hadOwnerRef.current = true;
    if (!enabled) return;

    const session = getStorageSession() ?? '';
    pruneForeignQueueDrafts(owner, session);
    if (
      queueKey !== Constants.NEW_CONVO &&
      !store.get(queuedMessagesByConvoId(Constants.NEW_CONVO)).some(isLocalEdit)
    ) {
      try {
        sessionStorage.removeItem(storageKey(owner, Constants.NEW_CONVO, session));
      } catch {
        // Ignore blocked sessionStorage.
      }
    }

    const queue = queuedMessagesByConvoId(queueKey);
    const key = storageKey(owner, queueKey, session);
    let written = false;
    try {
      written = sessionStorage.getItem(key) !== null;
    } catch {
      written = false;
    }
    const current = store.get(queue);
    const restored = read(key).filter((row) => !current.some((item) => item.id === row.id));
    if (restored.length) store.set(queue, [...current, ...restored]);

    const save = () => {
      const rows = store.get(queue).filter(isLocalEdit);
      try {
        if (rows.length) {
          sessionStorage.setItem(
            key,
            JSON.stringify(rows.map(({ id, text, draft }) => ({ id, text, draft }))),
          );
          written = true;
        } else if (written) {
          sessionStorage.removeItem(key);
          written = false;
        }
      } catch {
        // Private browsing can disable storage. The live queue still owns the draft.
      }
    };
    save();
    const unsub = store.sub(queue, save);
    return () => {
      unsub();
      save();
    };
  }, [store, owner, queueKey, enabled]);
}
