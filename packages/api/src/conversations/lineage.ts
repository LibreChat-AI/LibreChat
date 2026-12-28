import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';

/** The identity, parent link and timestamp of a message whose lineage is being ordered. */
export interface LineageMessage {
  messageId: string;
  parentMessageId?: string | null;
  createdAt: Date;
}

/** A message as it is read before cloning, with the timestamp still in its stored form. */
export interface LineageSource {
  messageId: string;
  parentMessageId?: string | null;
  createdAt?: Date | string | number | null;
}

/** A source message's clone identity: its new id, re-linked parent and ordered timestamp. */
export interface ClonedLineageEntry<T extends LineageSource> {
  source: T;
  messageId: string;
  parentMessageId: string;
  createdAt: Date;
}

export interface ClonedLineage<T extends LineageSource> {
  entries: ClonedLineageEntry<T>[];
  /** Source message id to cloned message id. */
  idMapping: Map<string, string>;
}

function indexById<T extends LineageMessage>(messages: readonly T[]): Map<string, T> {
  const byId = new Map<string, T>();
  for (const message of messages) {
    byId.set(message.messageId, message);
  }
  return byId;
}

function parentOf<T extends LineageMessage>(message: T, byId: Map<string, T>): T | undefined {
  const { parentMessageId } = message;
  if (!parentMessageId || parentMessageId === Constants.NO_PARENT) {
    return undefined;
  }
  return byId.get(parentMessageId);
}

/**
 * Severs the parent link that closes each cycle so the messages form a forest.
 * Every message joins at most one walk, so the pass is linear in the message count.
 * @returns Whether any cycle was found.
 */
export function breakParentCycles<T extends LineageMessage>(messages: readonly T[]): boolean {
  const byId = indexById(messages);
  const settled = new Set<T>();
  let cycleFound = false;

  for (const message of messages) {
    const chain = new Set<T>();
    let current: T | undefined = message;
    while (current != null && !settled.has(current)) {
      if (chain.has(current)) {
        current.parentMessageId = Constants.NO_PARENT;
        cycleFound = true;
        break;
      }
      chain.add(current);
      current = parentOf(current, byId);
    }
    for (const member of chain) {
      settled.add(member);
    }
  }

  return cycleFound;
}

/**
 * Moves each child's `createdAt` to one millisecond after its parent's whenever the child
 * would otherwise sort at or before it. Each chain is resolved once, downward from its
 * nearest settled ancestor, so the pass is linear in the message count. A cycle that
 * remains is treated as rooted where the walk re-entered it.
 */
export function orderParentTimestamps<T extends LineageMessage>(messages: readonly T[]): void {
  const byId = indexById(messages);
  const settled = new Set<T>();

  for (const message of messages) {
    const chain: T[] = [];
    const pending = new Set<T>();
    let current: T | undefined = message;
    while (current != null && !settled.has(current) && !pending.has(current)) {
      chain.push(current);
      pending.add(current);
      current = parentOf(current, byId);
    }

    let parentCreatedAt = current != null && settled.has(current) ? current.createdAt : undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
      const member = chain[i];
      if (parentCreatedAt != null && member.createdAt <= parentCreatedAt) {
        member.createdAt = new Date(parentCreatedAt.getTime() + 1);
      }
      parentCreatedAt = member.createdAt;
      settled.add(member);
    }
  }
}

/**
 * Makes imported messages a forest whose children sort after their parents:
 * cyclic parent links are severed first, then timestamps are ordered in one pass.
 */
export function orderMessageLineage<T extends LineageMessage>(messages: readonly T[]): void {
  if (breakParentCycles(messages)) {
    logger.warn(
      '[importers] Detected cyclic parent relationships while adjusting import timestamps',
    );
  }
  orderParentTimestamps(messages);
}

const toDate = (value: LineageSource['createdAt']): Date => {
  if (!(value instanceof Date) && typeof value !== 'string' && typeof value !== 'number') {
    return new Date();
  }
  if (value === '' || value === 0) {
    return new Date();
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : new Date();
};

/**
 * Assigns all clone ids before re-linking parents, independent of source order.
 * Missing parents become roots; cycles and timestamps are normalized on the clones only.
 */
export function cloneLineage<T extends LineageSource>(
  messages: readonly T[],
  createId: () => string,
): ClonedLineage<T> {
  const idMapping = new Map<string, string>();
  const ordered = [...messages].sort((a, b) => {
    if (a.parentMessageId === Constants.NO_PARENT) {
      return -1;
    }
    if (b.parentMessageId === Constants.NO_PARENT) {
      return 1;
    }
    return 0;
  });

  const entries = ordered.map((source): ClonedLineageEntry<T> => {
    const messageId = createId();
    idMapping.set(source.messageId, messageId);

    return {
      source,
      messageId,
      parentMessageId: source.parentMessageId || Constants.NO_PARENT,
      createdAt: toDate(source.createdAt),
    };
  });

  for (const entry of entries) {
    entry.parentMessageId =
      entry.parentMessageId === Constants.NO_PARENT
        ? Constants.NO_PARENT
        : (idMapping.get(entry.parentMessageId) ?? Constants.NO_PARENT);
  }
  orderMessageLineage(entries);

  return { entries, idMapping };
}

/**
 * The messages the target's tree starts with: the first messages of the chat or, when a message
 * above the target is missing, the messages left under that missing parent. A parent loop has no
 * top, so its members start the tree together. The first message listed under an id wins.
 */
function getLineageRoots<T extends Omit<LineageSource, 'createdAt'>>(
  messages: readonly T[],
  target: T,
): T[] {
  const messagesById = new Map<string, T>();
  for (const message of messages) {
    if (!messagesById.has(message.messageId)) {
      messagesById.set(message.messageId, message);
    }
  }

  const path = new Set<T>();
  let top = target;
  let current: T | undefined = target;
  while (current != null && !path.has(current)) {
    path.add(current);
    top = current;
    current = messagesById.get(current.parentMessageId || Constants.NO_PARENT);
  }

  if (current != null) {
    const walked = [...path];
    const loop = new Set(walked.slice(walked.indexOf(current)));
    return messages.filter((message) => loop.has(message));
  }

  const above = top.parentMessageId || Constants.NO_PARENT;
  return messages.filter((message) => (message.parentMessageId || Constants.NO_PARENT) === above);
}

function childrenByParent<T extends Omit<LineageSource, 'createdAt'>>(
  messages: readonly T[],
): Map<T['parentMessageId'], T[]> {
  const children = new Map<T['parentMessageId'], T[]>();
  for (const message of messages) {
    const siblings = children.get(message.parentMessageId);
    if (siblings) {
      siblings.push(message);
    } else {
      children.set(message.parentMessageId, [message]);
    }
  }
  return children;
}

/** The target's tree, level by level, down to and including the target's level. */
export function getMessagesUpToTargetLevel<T extends Omit<LineageSource, 'createdAt'>>(
  messages: T[],
  targetMessageId: string,
): T[] {
  if (messages.length === 1 && messages[0]?.messageId === targetMessageId) {
    return messages;
  }

  const target = messages.find((message) => message.messageId === targetMessageId);
  if (!target) {
    logger.error('Target message not found.');
    return [];
  }

  const children = childrenByParent(messages);
  let level = getLineageRoots(messages, target);
  const results = new Set(level);
  if (level.some((message) => message.messageId === targetMessageId)) {
    return Array.from(results);
  }

  const visited = new Set<string>();
  let found = false;
  while (!found && level.length > 0) {
    const next: T[] = [];
    for (const node of level) {
      if (visited.has(node.messageId)) {
        logger.warn('Cycle detected in message tree');
        continue;
      }
      visited.add(node.messageId);
      for (const child of children.get(node.messageId) ?? []) {
        if (visited.has(child.messageId)) {
          logger.warn('Cycle detected in message tree');
          continue;
        }
        next.push(child);
        results.add(child);
        found = found || child.messageId === targetMessageId;
      }
    }
    level = next;
  }

  return Array.from(results);
}

/**
 * The messages of the target's tree at the target's level and below. Those at the target's level
 * become first messages.
 */
export function splitAtTargetLevel<T extends Omit<LineageSource, 'createdAt'>>(
  messages: readonly T[],
  targetMessageId: string,
): T[] {
  const target = messages.find((message) => message.messageId === targetMessageId);
  if (!target) {
    logger.error('Target message not found.');
    return [];
  }

  const children = childrenByParent(messages);
  let level = getLineageRoots(messages, target);
  const levels = new Map<string, number>(level.map((message) => [message.messageId, 0]));
  for (let depth = 1; level.length > 0; depth++) {
    const next: T[] = [];
    for (const node of level) {
      for (const child of children.get(node.messageId) ?? []) {
        if (levels.has(child.messageId)) {
          continue;
        }
        next.push(child);
        levels.set(child.messageId, depth);
      }
    }
    level = next;
  }

  const targetLevel = levels.get(targetMessageId);
  if (targetLevel === undefined) {
    logger.error('Target level not found.');
    return [];
  }

  return messages.flatMap((message) => {
    const depth = levels.get(message.messageId);
    if (depth === undefined || depth < targetLevel) {
      return [];
    }
    return depth === targetLevel
      ? [{ ...message, parentMessageId: Constants.NO_PARENT }]
      : [message];
  });
}

/** Whether both messages exist and descend from different trees of the history. */
export function inSeparateTrees<T extends Omit<LineageSource, 'createdAt'>>(
  messages: readonly T[],
  firstId: string,
  secondId: string,
): boolean {
  const first = messages.find((message) => message.messageId === firstId);
  const second = messages.find((message) => message.messageId === secondId);
  if (first == null || second == null) {
    return false;
  }
  return !getLineageRoots(messages, second).includes(getLineageRoots(messages, first)[0]);
}

/**
 * Retrieves the target message, its ancestors up to the root, and every sibling along that
 * path, excluding the target's own children. The first message listed under an id wins.
 */
export function getAllMessagesUpToParent<T extends Omit<LineageSource, 'createdAt'>>(
  messages: readonly T[],
  targetMessageId: string,
): T[] {
  const messagesById = new Map<string, T>();
  for (const message of messages) {
    if (!messagesById.has(message.messageId)) {
      messagesById.set(message.messageId, message);
    }
  }

  const targetMessage = messagesById.get(targetMessageId);
  if (!targetMessage) {
    return [];
  }

  const pathToRoot = new Set<string>();
  let current: T | undefined = targetMessage;
  while (current != null && !pathToRoot.has(current.messageId)) {
    pathToRoot.add(current.messageId);
    const parentId: string = current.parentMessageId ?? Constants.NO_PARENT;
    if (parentId === Constants.NO_PARENT) {
      break;
    }
    current = messagesById.get(parentId);
  }

  return messages.filter(
    (message) =>
      message.messageId === targetMessageId ||
      (pathToRoot.has(message.messageId) && message.messageId !== targetMessageId) ||
      (message.parentMessageId != null &&
        pathToRoot.has(message.parentMessageId) &&
        message.parentMessageId !== targetMessageId),
  );
}
