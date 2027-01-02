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
type ToolOrigin = { responseId: string; [key: string]: unknown };
type CopiedResponseMeta = {
  responseInputRole?: string;
  responseClientToolOrigin?: ToolOrigin;
};
const storedMarker = new RegExp(PRIVATE_TEXT_MARKER, 'g');
const copiedBlocks = new WeakMap<object, string>();
const copiedTokens = new WeakMap<object, readonly string[]>();
const copiedResponseMeta = new WeakMap<object, CopiedResponseMeta>();

function readToolOrigin(value: unknown): ToolOrigin | undefined {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const responseId = Reflect.get(value, 'responseId');
  return typeof responseId === 'string' && responseId.length > 0
    ? { ...(value as Record<string, unknown>), responseId }
    : undefined;
}

function prepareCopiedMessage<T extends object>(
  source: CopyMessage,
  clone: T,
  nativeCopy: boolean,
  idMapping?: ReadonlyMap<string, string>,
): T {
  const carried = nativeCopy ? copiedResponseMeta.get(source) : undefined;
  const raw = (clone as { metadata?: unknown }).metadata;
  const base =
    raw != null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  const hasOrigin =
    base != null && Object.prototype.hasOwnProperty.call(base, 'responseClientToolOrigin');
  if (!carried && !hasOrigin) return clone;
  const merged = carried ? { ...base, ...carried } : { ...base };
  if (Object.prototype.hasOwnProperty.call(merged, 'responseClientToolOrigin')) {
    if (!nativeCopy) {
      delete merged.responseClientToolOrigin;
    } else if (idMapping) {
      const origin = readToolOrigin(merged.responseClientToolOrigin);
      const mapped = origin ? idMapping.get(origin.responseId) : undefined;
      if (origin && mapped) {
        merged.responseClientToolOrigin = { ...origin, responseId: mapped };
      } else {
        delete merged.responseClientToolOrigin;
      }
    }
  }
  if (Object.keys(merged).length === 0) {
    const { metadata: _omitted, ...withoutMetadata } = clone as T & { metadata?: unknown };
    return withoutMetadata as T;
  }
  return { ...clone, metadata: merged };
}

/** Only native callers supply server-loaded source rows. External imports use the default. */
export function saveCopiedMessage<T extends object>(
  builder: { saveMessage: (message: T) => CopyMessage },
  source: CopyMessage,
  clone: T,
  nativeCopy = false,
  idMapping?: ReadonlyMap<string, string>,
): void {
  const message = builder.saveMessage(prepareCopiedMessage(source, clone, nativeCopy, idMapping));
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
  const meta = copiedResponseMeta.get(source);
  if (meta != null) copiedResponseMeta.set(target, meta);
  return target;
}

/** Public snapshots gain only internal provenance from their authorized canonical read. */
export function createNativeCopyPreflight(
  preflight?: ShareContentPreflight,
): ShareContentPreflight {
  return async (snapshot, context) => {
    await preflight?.(snapshot, context);
    const trusted = getPrivateTextInspectionTokens(context?.canonicalMessages ?? []);
    const canonicalToShared = new Map<string, string>();
    // The share projection anonymizes ids in place, preserving canonical row order.
    for (const [index, message] of snapshot.messages.entries()) {
      const canonicalId = context?.canonicalMessages[index]?.messageId;
      if (typeof canonicalId === 'string' && typeof message.messageId === 'string') {
        canonicalToShared.set(canonicalId, message.messageId);
      }
    }
    for (const [index, message] of snapshot.messages.entries()) {
      const canonical = context?.canonicalMessages[index];
      const block = canonical?.providerBlock;
      if (block) copiedBlocks.set(message, block);
      const canonicalMeta = canonical?.metadata;
      if (
        canonicalMeta != null &&
        typeof canonicalMeta === 'object' &&
        !Array.isArray(canonicalMeta)
      ) {
        const role = Reflect.get(canonicalMeta, 'responseInputRole');
        const origin = readToolOrigin(Reflect.get(canonicalMeta, 'responseClientToolOrigin'));
        const mapped = origin ? canonicalToShared.get(origin.responseId) : undefined;
        const carried: CopiedResponseMeta = {
          ...(typeof role === 'string' && { responseInputRole: role }),
          ...(origin && mapped && { responseClientToolOrigin: { ...origin, responseId: mapped } }),
        };
        if (carried.responseInputRole != null || carried.responseClientToolOrigin != null) {
          copiedResponseMeta.set(message, carried);
        }
      }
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
