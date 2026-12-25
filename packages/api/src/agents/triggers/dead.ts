import { runAsSystem } from '@librechat/data-schemas';
import type {
  AgentTriggerDeliveryMethods,
  AgentTriggerDeadLetterPage,
  AgentTriggerDeadLetter,
} from '@librechat/data-schemas';
import type { AgentTriggerService } from './service';
import { AgentTriggerServiceUnavailableError } from './service';
import { SUBSCRIPTION_SOURCE } from '../authority/context';

/**
 * Why a dead letter was left as it was: `conflict` when it is no longer in a state the
 * action applies to, `unavailable` when this server cannot run the delivery queue.
 */
export type DeadLetterOutcome =
  | { ok: true }
  | { ok: false; error: { code: 'conflict' | 'unavailable' } };

/**
 * Administrative access to dead trigger deliveries. Every call names one tenant partition
 * (`undefined` is the tenantless one) and reaches no row outside it.
 */
export interface DeadLetters {
  list: (
    tenantId: string | undefined,
    page: { limit: number; offset: number },
  ) => Promise<AgentTriggerDeadLetterPage>;
  /** Null when the partition holds no dead letter with this id. */
  get: (tenantId: string | undefined, id: string) => Promise<AgentTriggerDeadLetter | null>;
  requeue: (tenantId: string | undefined, id: string) => Promise<DeadLetterOutcome>;
  dismiss: (tenantId: string | undefined, id: string) => Promise<DeadLetterOutcome>;
}

export interface DeadLetterDeps {
  methods: Pick<
    AgentTriggerDeliveryMethods,
    'listAgentTriggerDeadLetterPage' | 'getAgentTriggerDeadLetter' | 'dismissAgentTriggerDeadLetter'
  >;
  /** The trigger service's requeue, which also wakes the delivery engine. */
  requeue: AgentTriggerService['requeue'];
  /** Which of these deliveries have a run on record. A second run of one is refused. */
  onRecord?: (deliveryKeys: readonly string[]) => Promise<ReadonlySet<string>>;
}

const CONFLICT: DeadLetterOutcome = { ok: false, error: { code: 'conflict' } };

/**
 * Sources that reserve a run record and a capacity slot before they enqueue, and whose sweep
 * ends both once the delivery is dead. Reviving such a delivery would start a run that no
 * record or slot covers, so it is run again from its source instead: a schedule is run now.
 */
const RESERVING_SOURCES: readonly string[] = ['schedule'];

/**
 * The queue is written by workers outside any request, so its rows are read as the system
 * and the partition is part of each query rather than taken from the caller's context.
 */
export function createDeadLetters({ methods, requeue, onRecord }: DeadLetterDeps): DeadLetters {
  /** An event that is on record cannot run again, so no requeue is offered for it. */
  const describe = async (letters: AgentTriggerDeadLetter[]): Promise<AgentTriggerDeadLetter[]> => {
    const keys = letters.flatMap(({ source, deliveryKey }) =>
      source === SUBSCRIPTION_SOURCE ? [deliveryKey] : [],
    );
    const recorded = keys.length > 0 ? await onRecord?.(keys) : undefined;
    return letters.map((letter) =>
      (letter.source != null && RESERVING_SOURCES.includes(letter.source)) ||
      recorded?.has(letter.deliveryKey)
        ? { ...letter, requeueable: false }
        : letter,
    );
  };
  const get: DeadLetters['get'] = (tenantId, id) =>
    runAsSystem(async () => {
      const letter = await methods.getAgentTriggerDeadLetter(tenantId, id);
      return letter == null ? null : (await describe([letter]))[0];
    });

  return {
    list: (tenantId, page) =>
      runAsSystem(async () => {
        const found = await methods.listAgentTriggerDeadLetterPage(tenantId, page);
        return { letters: await describe(found.letters), total: found.total };
      }),
    get,
    requeue: async (tenantId, id) => {
      try {
        if (onRecord != null && (await get(tenantId, id))?.requeueable === false) return CONFLICT;
        const revived = await requeue(id, undefined, { tenantId, except: RESERVING_SOURCES });
        return revived == null ? CONFLICT : { ok: true };
      } catch (error) {
        if (error instanceof AgentTriggerServiceUnavailableError) {
          return { ok: false, error: { code: 'unavailable' } };
        }
        throw error;
      }
    },
    dismiss: async (tenantId, id) =>
      (await runAsSystem(async () => methods.dismissAgentTriggerDeadLetter(tenantId, id)))
        ? { ok: true }
        : CONFLICT,
  };
}
