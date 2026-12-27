import { runAsSystem } from '@librechat/data-schemas';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { AgentTriggerEnvelope, StoredAgentTriggerEnvelope } from './envelope';
import type { PrivateTexts, TextPolicy } from '~/protection/private/redact';
import type { UserTextKeyOptions } from '~/protection/private/keys';
import type { GetAppConfigOptions } from '~/app/service';
import { createWriterKeys, findPrivateTexts, markerOf } from '~/protection/private/redact';
import { getAppConfigOptionsFromUser, withSourceIdentity } from '~/app/service';
import { createUserTextCipher } from '~/protection/private/crypto';
import { createUserTextKeys } from '~/protection/private/keys';
import { SUBSCRIPTION_SOURCE } from '../authority/context';
import { parseAgentTriggerEnvelope } from './envelope';
import { AgentTriggerExecutionError } from './host';
import { getMessageFilterPii } from '../policy';

/** The code of a delivery that ended because its original cannot be opened any more. */
export const PRIVATE_TEXT_GONE = 'PRIVATE_TEXT_GONE';
/** The code of a delivery that ended because its text could not be protected, so it was not kept. */
export const PRIVATE_TEXT_REFUSED = 'PRIVATE_TEXT_REFUSED';

/** What a delivery keeps in place of a text that could not be protected. */
const WITHHELD = '[withheld]';

/** Whose `input` a person wrote as it is stored. Any other source is stored as it comes. */
const OWNER_SOURCES: ReadonlySet<string> = new Set(['schedule', SUBSCRIPTION_SOURCE]);

type Owner = Pick<IUser, 'role' | 'tenantId' | 'idOnTheSource' | 'agentTriggerDeletionStartedAt'>;

export interface TriggerTextOptions extends UserTextKeyOptions {
  getUser(userId: string, fields: string): Promise<Owner | null>;
  getAppConfig(options: GetAppConfigOptions): Promise<AppConfig>;
}

export interface TriggerText {
  /** Whether the text of a delivery is its owner's, so that their policy decides how it is kept. */
  isOwned(envelope: AgentTriggerEnvelope): boolean;
  /** The policy for a person's text. `null` for one who is gone or whose account is being deleted. */
  readPolicy(userId: string): Promise<TextPolicy | null>;
  /**
   * The envelope with markers, and its original sealed under its owner's key. `undefined` where
   * nothing has to be replaced. The markers depend on the text alone, so a repeated delivery is
   * the same one. A text that may not go on, or whose owner's key does not open, is left out: that
   * delivery is stored without it and ends when its run would start. Rejects while the database
   * cannot be asked; nothing is stored then.
   */
  seal(
    envelope: AgentTriggerEnvelope,
    policy: TextPolicy,
  ): Promise<{ envelope: AgentTriggerEnvelope; sealedInput: string } | undefined>;
  /** What a run is given: the envelope with its original. The stored one stays as it is. */
  open(stored: unknown): Promise<unknown>;
}

const isSealed = (stored: unknown): stored is StoredAgentTriggerEnvelope =>
  stored != null && typeof stored === 'object' && 'sealedInput' in stored;

/** Ties an original to its delivery and to the text that stands in for it. */
const bindingOf = ({ deliveryId, input }: AgentTriggerEnvelope): string[] => [
  'trigger-input',
  deliveryId,
  input,
];

/** Ends a delivery for good: no later attempt can open its text. */
const ended = ({ mode }: AgentTriggerEnvelope, code: string, message: string) =>
  new AgentTriggerExecutionError(message, { mode, certainty: 'definite', retryable: false, code });

/** Keeps the text of schedules and subscriptions out of the queue's rows, where `redact` finds something. */
export function createTriggerText(options: TriggerTextOptions): TriggerText {
  const readKey = createWriterKeys(options);
  const keys = createUserTextKeys(options);
  return {
    isOwned: ({ event }) => OWNER_SOURCES.has(event.source.type),
    async readPolicy(userId) {
      const fields = 'role tenantId idOnTheSource agentTriggerDeletionStartedAt';
      const owner = withSourceIdentity(
        await runAsSystem(async () => await options.getUser(userId, fields)),
      );
      if (owner == null || owner.agentTriggerDeletionStartedAt != null) return null;
      const config = await options.getAppConfig({
        ...getAppConfigOptionsFromUser({ ...owner, id: userId }),
        failClosed: true,
      });
      return { filters: config.filters, legacyPii: getMessageFilterPii(config) };
    },
    async seal(envelope, policy) {
      const withheld = { envelope: { ...envelope, input: WITHHELD }, sealedInput: '' };
      let found: PrivateTexts | undefined;
      try {
        found = findPrivateTexts([envelope.input], policy);
      } catch {
        return withheld;
      }
      if (!found) return undefined;
      const { userId } = envelope.principal;
      const writer = await readKey(userId).catch(async () => {
        // A key that does not open concerns this person alone. An outage rejects here too.
        await keys.find(userId);
        return undefined;
      });
      if (!writer) return withheld;
      const [input] = found.write(markerOf(writer.cipher));
      const kept = { ...envelope, input };
      return { envelope: kept, sealedInput: writer.cipher.seal(envelope.input, bindingOf(kept)) };
    },
    async open(stored) {
      if (!isSealed(stored)) return stored;
      const envelope = parseAgentTriggerEnvelope(stored);
      if (!stored.sealedInput) {
        throw ended(
          envelope,
          PRIVATE_TEXT_REFUSED,
          'The prompt of this run has private details that could not be protected. It was not sent to the model.',
        );
      }
      const key = await keys.find(envelope.principal.userId);
      try {
        if (key == null) throw new Error('No key');
        const input = createUserTextCipher(key).open(stored.sealedInput, bindingOf(envelope));
        return { ...envelope, input };
      } catch {
        throw ended(
          envelope,
          PRIVATE_TEXT_GONE,
          'The prompt of this run was stored encrypted and can no longer be opened.',
        );
      }
    },
  };
}
