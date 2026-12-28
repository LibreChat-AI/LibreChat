import type { ChannelRunRecord, ChannelRunStorage } from '@librechat/data-schemas';
import type { UserTextKeyOptions } from '~/protection/private/keys';
import type { TextPolicy } from '~/protection/private/redact';
import { createTextMarker, WITHHELD } from '~/protection/private/stored';

export interface ChannelTextOptions extends UserTextKeyOptions {
  /** The filters of the person a run acts for. */
  readPolicy(tenantId: string, userId: string): Promise<TextPolicy>;
}

type Asker = Pick<ChannelRunRecord, 'tenantId' | 'principal'>;

export interface ChannelText {
  /**
   * The text of a thread as a run may keep it. It may be other people's, so no original is kept:
   * where a value cannot be replaced, the whole text is left out.
   */
  replace(asker: Asker, text: string): Promise<string>;
  /** Storage that takes a message only with markers where `redact` finds something in it. */
  protect(storage: ChannelRunStorage): ChannelRunStorage;
}

/** Whether a run lacks a text that could not be protected, so that it has to be refused. */
export const lacksText = ({
  admission,
  execution,
}: Pick<ChannelRunRecord, 'admission' | 'execution'>): boolean =>
  admission.withheld === true || execution?.threadContext === WITHHELD;

/**
 * Keeps private details out of what the runs of a Slack connection store. The markers are those of
 * the person who asks, the same for a value in the message and in its thread. No original is kept:
 * the message stays readable where it was written.
 */
export function createChannelText(options: ChannelTextOptions): ChannelText {
  const mark = createTextMarker(options);
  const read = async ({ tenantId, principal: { userId } }: Asker, text: string) =>
    text ? mark(userId, text, await options.readPolicy(tenantId, userId)) : undefined;
  return {
    async replace(asker, text) {
      const marked = await read(asker, text);
      if (!marked) return text;
      return marked.ok ? marked.text : WITHHELD;
    },
    protect: (storage) => ({
      ...storage,
      async admit(input, now) {
        const marked = await read(input, input.admission.input);
        if (!marked) return storage.admit(input, now);
        const admission = marked.ok
          ? { ...input.admission, input: marked.text }
          : { ...input.admission, input: WITHHELD, withheld: true as const };
        return storage.admit({ ...input, admission }, now);
      },
    }),
  };
}
