import type { ExtractionLifetime } from './lifetime';
import { assertExtractionActive } from './lifetime';
import { ExtractionServiceError } from './client';
import { recordAgentUpload } from '../orphan';

export interface ExtractionUploadPersistence {
  readonly selected: boolean;
  select(): void;
  assertActive(): void;
  wait<T>(pending: Promise<T>): Promise<T>;
}

/** Request-owned checkpoints remain live after extraction releases its transport listeners. */
export function createExtractionUploadPersistence(
  owner: ExtractionLifetime,
): ExtractionUploadPersistence {
  let selected = false;
  const assertActive = () => {
    if (selected) assertExtractionActive(owner);
  };
  return {
    get selected() {
      return selected;
    },
    select() {
      selected = true;
      assertActive();
    },
    assertActive,
    async wait(pending) {
      // Retention starts independently; an early cancellation must still observe its rejection.
      void pending.catch(() => undefined);
      assertActive();
      try {
        return await pending;
      } finally {
        assertActive();
      }
    },
  };
}

/**
 * Uses the existing upload rollback for a resource link or a failed record write.
 * A late disconnect suppresses success while retaining a committed record and its bytes.
 */
export async function commitExtractionUpload<T>({
  persistence,
  cleanup,
  link,
  addLink,
  removeLinks,
  createRecord,
}: Parameters<typeof recordAgentUpload<T>>[0] & {
  persistence: ExtractionUploadPersistence;
}): Promise<T> {
  const value = await recordAgentUpload({
    cleanup,
    link,
    addLink,
    removeLinks,
    assertActive: persistence.assertActive,
    async createRecord() {
      const result = await createRecord();
      if (persistence.selected && result == null) {
        throw new ExtractionServiceError('PERSISTENCE_FAILED');
      }
      return result;
    },
  });
  persistence.assertActive();
  return value;
}
