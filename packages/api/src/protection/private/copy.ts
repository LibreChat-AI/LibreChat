import { PRIVATE_TEXT_MARKER } from 'librechat-data-provider';
import type { MessageMethods } from '@librechat/data-schemas';
import type { ShareContentPreflight } from '../../shared-links/protection';
import { getPrivateTextInspectionTokens } from './submission';

type CopyMessage = {
  readonly isCreatedByUser?: boolean;
  readonly messageId?: string;
  readonly text?: string;
  readonly privacyRevision?: string;
  readonly privateTextTokens?: readonly string[];
  readonly providerBlock?: string;
};
const storedMarker = new RegExp(PRIVATE_TEXT_MARKER, 'g');
const copiedBlocks = new WeakMap<object, string>();
const copiedTokens = new WeakMap<object, readonly string[]>();

/** Only native callers supply server-loaded source rows. External imports use the default. */
export function saveCopiedMessage<T extends object>(
  builder: { saveMessage: (message: T) => CopyMessage },
  source: CopyMessage,
  clone: T,
  nativeCopy = false,
): void {
  const message = builder.saveMessage(clone);
  if (!nativeCopy) {
    return;
  }
  const block = copiedBlocks.get(source) ?? source.providerBlock;
  if (block) copiedBlocks.set(message, block);
  const trusted = copiedTokens.get(source) ?? [...getPrivateTextInspectionTokens([source])];
  const tokens = trusted.filter((token) => message.text?.includes(token));
  if (tokens.length > 0) {
    copiedTokens.set(message, tokens);
  }
}

export function getNativeCopyProvenance(messages: readonly CopyMessage[]): {
  privateTextTokens: ReadonlyMap<string, readonly string[]>;
  providerBlocks?: ReadonlyMap<string, string>;
} {
  const tokens = new Map<string, readonly string[]>();
  const blocks = new Map<string, string>();
  for (const message of messages) {
    const block = copiedBlocks.get(message);
    if (block && message.messageId) blocks.set(message.messageId, block);
    const trusted = copiedTokens.get(message);
    if (message.messageId && trusted != null) {
      tokens.set(message.messageId, trusted);
    }
  }
  return { privateTextTokens: tokens, ...(blocks.size && { providerBlocks: blocks }) };
}

export function getNativeCopyInspectionTokens(
  messages: readonly CopyMessage[],
): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const message of messages) {
    for (const token of copiedTokens.get(message) ?? []) {
      tokens.add(token);
    }
  }
  return tokens;
}

/** No extra metadata or persistence work for ordinary imports. */
export function saveNativeCopyMessages(
  save: MessageMethods['bulkSaveMessages'],
  messages: Parameters<MessageMethods['bulkSaveMessages']>[0],
): Promise<unknown> {
  const provenance = getNativeCopyProvenance(messages);
  return provenance.providerBlocks || provenance.privateTextTokens.size > 0
    ? save(messages, true, provenance)
    : save(messages, true);
}

export function transferNativeCopyProvenance<T extends object>(source: object, target: T): T {
  const block = copiedBlocks.get(source);
  if (block) copiedBlocks.set(target, block);
  const tokens = copiedTokens.get(source);
  if (tokens != null) {
    copiedTokens.set(target, tokens);
  }
  return target;
}

/** Public snapshots gain only internal provenance from their authorized canonical read. */
export function createNativeCopyPreflight(
  preflight?: ShareContentPreflight,
): ShareContentPreflight {
  return async (snapshot, context) => {
    await preflight?.(snapshot, context);
    const trusted = getPrivateTextInspectionTokens(context?.canonicalMessages ?? []);
    // The share projection anonymizes ids in place, preserving canonical row order.
    for (const [index, message] of snapshot.messages.entries()) {
      const block = context?.canonicalMessages[index]?.providerBlock;
      if (block) copiedBlocks.set(message, block);
      const tokens: string[] = [];
      if (message.isCreatedByUser === true && typeof message.text === 'string') {
        for (const match of message.text.matchAll(storedMarker)) {
          if (trusted.has(match[0])) {
            tokens.push(match[0]);
          }
        }
      }
      if (tokens.length > 0) {
        copiedTokens.set(message, tokens);
      }
    }
  };
}
