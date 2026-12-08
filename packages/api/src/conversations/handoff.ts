import { createHash } from 'node:crypto';
import { ForkOptions } from 'librechat-data-provider';
import type {
  HandoffForkFact,
  HandoffIntent,
  HandoffScope,
  HandoffStore,
} from '@librechat/data-schemas';
import type { createNativeFork } from './fork';
import { getSafeErrorMetadata } from '~/utils/errors';

type Fork = ReturnType<typeof createNativeFork>['forkConversationWithAnchor'];
type Options = Pick<Parameters<Fork>[0], 'filters' | 'legacyPii' | 'interfaceConfig'>;
type Draft = Omit<HandoffIntent, 'inputDigest'> & { input: string };
type Result = { status: 'denied' | 'unconfirmed' } | { status: 'copied'; fact: HandoffForkFact };

interface Ports {
  store: HandoffStore;
  /** Check current source visibility and permission to use the exact stored target agent. */
  authorize(scope: HandoffScope, intent: HandoffIntent): Promise<Options | false>;
  fork: Fork;
  logger: { error(message: string, metadata: object): void };
}

interface Handoff {
  /** Issue from an already-authorized server selection. Copy and replay require fresh authority. */
  issue(scope: HandoffScope, draft: Draft): Promise<{ id: string }>;
  copy(scope: HandoffScope, id: string, input: string): Promise<Result>;
}

function digest(input: string): string {
  return createHash('sha256').update(input, 'utf16le').digest('hex');
}

function active(intent: HandoffIntent): boolean {
  return intent.expiresAt.getTime() > Date.now();
}

/** Does not admit, enqueue or start a turn, including on replay. */
export function createSessionHandoff({ store, authorize, fork, logger }: Ports): Handoff {
  return {
    async issue(scope, draft) {
      const { selection, targetAgent, expiresAt, input } = structuredClone(draft);
      const { conversationId, anchor, lineage } = selection;
      const intent = {
        selection: { conversationId, anchor, lineage },
        targetAgent,
        expiresAt,
        inputDigest: digest(input),
      };
      if (
        !active(intent) ||
        !targetAgent ||
        !conversationId ||
        !anchor ||
        lineage[lineage.length - 1] !== anchor ||
        new Set(lineage).size !== lineage.length
      ) {
        throw new TypeError('Invalid handoff intent');
      }
      return store.issue({ ...scope }, intent);
    },
    async copy(principal, id, input) {
      const scope = { ...principal };
      try {
        const entry = await store.read(scope, id);
        if (entry == null || entry.intent.inputDigest !== digest(input))
          return { status: 'denied' };
        const { intent, fact } = entry;
        if (!(await authorize(scope, structuredClone(intent))) || !active(intent)) {
          return { status: 'denied' };
        }
        if (fact != null) return { status: 'copied', fact };

        // Only this call's acknowledged claim can invoke the native copy. Never release it.
        const claim = await store.claim(scope, id);
        if (claim == null) return { status: 'unconfirmed' };
        const options = await authorize(scope, structuredClone(intent));
        if (!options || !active(intent)) return { status: 'denied' };
        const { conversationId, anchor, lineage } = intent.selection;
        const result = await fork({
          filters: options.filters,
          legacyPii: options.legacyPii,
          interfaceConfig: options.interfaceConfig,
          originalConvoId: conversationId,
          targetMessageId: anchor,
          requestUserId: scope.userId,
          option: ForkOptions.DIRECT_PATH,
          expectedLineage: lineage,
          transcriptOnly: true,
        });
        if (result.status === 'anchor_not_selected') return { status: 'denied' };
        if (
          result.status !== 'copied' ||
          result.anchor.sourceMessageId !== anchor ||
          !(await store.record(scope, id, claim, result))
        ) {
          return { status: 'unconfirmed' };
        }
        if (!(await authorize(scope, structuredClone(intent))) || !active(intent)) {
          return { status: 'denied' };
        }
        return { status: 'copied', fact: result };
      } catch (error) {
        logger.error('Session handoff copy not confirmed', getSafeErrorMetadata(error));
        return { status: 'unconfirmed' };
      }
    },
  };
}
