import { createHash } from 'node:crypto';
import { Constants } from 'librechat-data-provider';
import type { ConversationImportLimits } from 'librechat-data-provider';
import { ConversationImportError } from '~/conversations/import';
import { ZipBombError } from '~/files/documents/zipSafety';

const TOO_COMPLEX = 'Conversation export is too complex';
const CHILDREN_SENTINEL = Symbol('librechat-children');
const precomputedDigests = new WeakMap<object, string>();

const FLAG_HAS_CHILDREN = 1;
const FLAG_EXPECT_COMMA = 2;
const FLAG_AFTER_COMMA = 4;
const FLAG_IN_CHILDREN = 8;
const FLAG_CHILDREN_EXPECT_COMMA = 16;
const FLAG_CHILDREN_AFTER_COMMA = 32;

export function getPrecomputedImportDigest(data: object): string | undefined {
  return precomputedDigests.get(data);
}

export class InvalidExport extends Error {}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function skipWhitespace(text: string, pos: number): number {
  const len = text.length;
  while (pos < len && isJsonWhitespace(text.charCodeAt(pos))) {
    pos++;
  }
  return pos;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function isLibreChatMessage(value: Record<string, unknown>): boolean {
  return (
    typeof value.messageId === 'string' &&
    value.messageId.length > 0 &&
    (typeof value.text === 'string' ||
      Array.isArray(value.content) ||
      Array.isArray(value.files) ||
      Array.isArray(value.attachments) ||
      typeof value.sender === 'string' ||
      typeof value.isCreatedByUser === 'boolean')
  );
}

function hasMessageBody(value: Record<string, unknown>): boolean {
  return Boolean(
    value.text ||
      value.content ||
      (Array.isArray(value.files) && value.files.length > 0) ||
      (Array.isArray(value.attachments) && value.attachments.length > 0),
  );
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidExport();
  }
}

function scanStringEnd(text: string, start: number): number {
  const len = text.length;
  let i = start + 1;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 92) {
      i += 2;
      continue;
    }
    if (c === 34) {
      return i + 1;
    }
    i++;
  }
  throw new InvalidExport();
}

function parseJsonString(text: string, start: number): { value: string; nextPos: number } {
  if (start >= text.length || text.charCodeAt(start) !== 34) {
    throw new InvalidExport();
  }
  const end = scanStringEnd(text, start);
  try {
    return { value: JSON.parse(text.slice(start, end)) as string, nextPos: end };
  } catch {
    throw new InvalidExport();
  }
}

function parseBoundedValue(
  text: string,
  start: number,
  baseDepth: number,
  maxDepth: number,
): { value: unknown; nextPos: number } {
  const len = text.length;
  if (start >= len) {
    throw new InvalidExport();
  }
  const first = text.charCodeAt(start);
  if (first === 34) {
    return parseJsonString(text, start);
  }
  if (first === 91 || first === 123) {
    let depth = baseDepth;
    let quoted = false;
    let i = start;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (quoted) {
        if (c === 92) {
          i += 2;
          continue;
        }
        if (c === 34) {
          quoted = false;
        }
      } else if (c === 34) {
        quoted = true;
      } else if (c === 91 || c === 123) {
        depth++;
        if (depth > maxDepth) {
          throw new ZipBombError(TOO_COMPLEX);
        }
      } else if (c === 93 || c === 125) {
        depth--;
        if (depth === baseDepth) {
          const end = i + 1;
          try {
            return { value: JSON.parse(text.slice(start, end)), nextPos: end };
          } catch {
            throw new InvalidExport();
          }
        }
      }
      i++;
    }
    throw new InvalidExport();
  }

  let end = start;
  while (end < len) {
    const c = text.charCodeAt(end);
    if (isJsonWhitespace(c) || c === 44 || c === 93 || c === 125) {
      break;
    }
    end++;
  }
  if (end === start) {
    throw new InvalidExport();
  }
  try {
    return { value: JSON.parse(text.slice(start, end)), nextPos: end };
  } catch {
    throw new InvalidExport();
  }
}

interface ParsedTree {
  nodes: unknown[];
  isMessage: boolean[];
  parentIndices: number[];
  rootIndices: number[];
  childrenOf: number[][];
}

function hashNestedLibreChatRoot(
  root: Record<string, unknown>,
  trees: Map<string, ParsedTree>,
): string {
  const hash = createHash('sha256').update('LibreChat');
  hash.update('{');
  const rootKeys = Object.keys(root);
  let emittedRoot = false;
  for (const key of rootKeys) {
    const val = root[key];
    if (val === undefined && !trees.has(key)) {
      continue;
    }
    if (emittedRoot) {
      hash.update(',');
    }
    emittedRoot = true;
    hash.update(JSON.stringify(key));
    hash.update(':');
    const tree = trees.get(key);
    if (!tree) {
      hash.update(JSON.stringify(val));
      continue;
    }

    type Frame =
      | { kind: 'array'; indices: number[]; pos: number }
      | {
          kind: 'object';
          msg: Record<string, unknown>;
          index: number;
          keys: string[];
          pos: number;
        };
    const stack: Frame[] = [{ kind: 'array', indices: tree.rootIndices, pos: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.kind === 'array') {
        if (frame.pos === 0) {
          hash.update('[');
        }
        if (frame.pos < frame.indices.length) {
          if (frame.pos > 0) {
            hash.update(',');
          }
          const idx = frame.indices[frame.pos++];
          if (tree.isMessage[idx]) {
            const msg = tree.nodes[idx] as Record<string, unknown>;
            stack.push({
              kind: 'object',
              msg,
              index: idx,
              keys: Object.keys(msg),
              pos: 0,
            });
          } else {
            hash.update(JSON.stringify(tree.nodes[idx]));
          }
        } else {
          hash.update(']');
          stack.pop();
        }
      } else {
        if (frame.pos === 0) {
          hash.update('{');
        }
        if (frame.pos < frame.keys.length) {
          if (frame.pos > 0) {
            hash.update(',');
          }
          const mk = frame.keys[frame.pos++];
          hash.update(JSON.stringify(mk));
          hash.update(':');
          const mv = frame.msg[mk];
          if (mv === CHILDREN_SENTINEL) {
            stack.push({ kind: 'array', indices: tree.childrenOf[frame.index], pos: 0 });
          } else {
            hash.update(JSON.stringify(mv));
          }
        } else {
          hash.update('}');
          stack.pop();
        }
      }
    }
  }
  hash.update('}');
  return hash.digest('hex');
}

function finalizeFlatTree(tree: ParsedTree): Record<string, unknown>[] {
  const effectiveParentIds = new Array<string>(tree.nodes.length);
  const result: Record<string, unknown>[] = [];
  for (let i = 0; i < tree.nodes.length; i++) {
    if (!tree.isMessage[i]) {
      throw new ConversationImportError('Invalid LibreChat file format', 400);
    }
    const parentIdx = tree.parentIndices[i];
    const inheritedParent = parentIdx === -1 ? Constants.NO_PARENT : effectiveParentIds[parentIdx];
    const msg = tree.nodes[i] as Record<string, unknown>;
    if (msg.children != null && msg.children !== CHILDREN_SENTINEL) {
      throw new ConversationImportError('Invalid LibreChat file format', 400);
    }
    delete msg.children;
    if (!hasMessageBody(msg)) {
      effectiveParentIds[i] = inheritedParent;
      continue;
    }
    msg.parentMessageId = inheritedParent;
    msg.isUserSubmitted = true;
    effectiveParentIds[i] =
      typeof msg.messageId === 'string' && msg.messageId.length > 0
        ? msg.messageId
        : inheritedParent;
    result.push(msg);
  }
  return result;
}

/**
 * Iteratively parses a LibreChat recursive `messages` or `messagesTree` JSON array,
 * recording parent-child links without recursion so the tree can be both canonically
 * hashed and flattened in pre-order DFS. Effective depth stays at 3 for every message
 * object, while every non-`children` property on a message (such as `content`, `files`,
 * or `feedback`) is bounded by `maxDepth`.
 */
function parseMessageTree(
  text: string,
  start: number,
  maxDepth: number,
): { tree: ParsedTree; nextPos: number } {
  if (2 > maxDepth) {
    throw new ZipBombError(TOO_COMPLEX);
  }
  const len = text.length;
  let pos = start + 1; // skip '['

  const nodes: unknown[] = [];
  const isMessage: boolean[] = [];
  const parentIndices: number[] = [];
  const rootIndices: number[] = [];
  const childrenOf: number[][] = [];

  const stackMsgs: Record<string, unknown>[] = [];
  const stackIndices: number[] = [];
  const stackRawDepths: number[] = [];
  const stackFlags: number[] = [];

  let rootExpectComma = false;
  let rootAfterComma = false;

  for (;;) {
    pos = skipWhitespace(text, pos);
    if (pos >= len) {
      throw new InvalidExport();
    }

    if (stackMsgs.length === 0) {
      const c = text.charCodeAt(pos);
      if (c === 93) {
        if (rootAfterComma) {
          throw new InvalidExport();
        }
        return {
          tree: { nodes, isMessage, parentIndices, rootIndices, childrenOf },
          nextPos: pos + 1,
        };
      }
      if (rootExpectComma) {
        if (c !== 44) {
          throw new InvalidExport();
        }
        pos++;
        rootExpectComma = false;
        rootAfterComma = true;
        continue;
      }
      if (c === 123) {
        if (3 > maxDepth) {
          throw new ZipBombError(TOO_COMPLEX);
        }
        pos++;
        const msg: Record<string, unknown> = {};
        const idx = nodes.length;
        nodes.push(msg);
        isMessage.push(true);
        parentIndices.push(-1);
        rootIndices.push(idx);
        childrenOf.push([]);
        stackMsgs.push(msg);
        stackIndices.push(idx);
        stackRawDepths.push(3);
        stackFlags.push(0);
        rootExpectComma = true;
        rootAfterComma = false;
        continue;
      }
      const parsed = parseBoundedValue(text, pos, 2, maxDepth);
      const idx = nodes.length;
      nodes.push(parsed.value);
      isMessage.push(false);
      parentIndices.push(-1);
      rootIndices.push(idx);
      childrenOf.push([]);
      pos = parsed.nextPos;
      rootExpectComma = true;
      rootAfterComma = false;
      continue;
    }

    const top = stackMsgs.length - 1;
    const msg = stackMsgs[top];
    const msgIdx = stackIndices[top];
    const rawDepth = stackRawDepths[top];
    let flags = stackFlags[top];
    const c = text.charCodeAt(pos);

    if ((flags & FLAG_IN_CHILDREN) !== 0) {
      if (c === 93) {
        if ((flags & FLAG_CHILDREN_AFTER_COMMA) !== 0) {
          throw new InvalidExport();
        }
        pos++;
        flags &= ~(FLAG_IN_CHILDREN | FLAG_CHILDREN_EXPECT_COMMA | FLAG_CHILDREN_AFTER_COMMA);
        flags |= FLAG_EXPECT_COMMA;
        flags &= ~FLAG_AFTER_COMMA;
        stackFlags[top] = flags;
        continue;
      }
      if ((flags & FLAG_CHILDREN_EXPECT_COMMA) !== 0) {
        if (c !== 44) {
          throw new InvalidExport();
        }
        pos++;
        flags &= ~FLAG_CHILDREN_EXPECT_COMMA;
        flags |= FLAG_CHILDREN_AFTER_COMMA;
        stackFlags[top] = flags;
        continue;
      }
      if (c === 123) {
        pos++;
        const child: Record<string, unknown> = {};
        const childIdx = nodes.length;
        nodes.push(child);
        isMessage.push(true);
        parentIndices.push(msgIdx);
        childrenOf[msgIdx].push(childIdx);
        childrenOf.push([]);
        flags |= FLAG_CHILDREN_EXPECT_COMMA;
        flags &= ~FLAG_CHILDREN_AFTER_COMMA;
        stackFlags[top] = flags;
        stackMsgs.push(child);
        stackIndices.push(childIdx);
        stackRawDepths.push(rawDepth + 2);
        stackFlags.push(0);
        continue;
      }
      if (rawDepth + 1 > maxDepth) {
        throw new ZipBombError(TOO_COMPLEX);
      }
      const parsed = parseBoundedValue(text, pos, rawDepth + 1, maxDepth);
      const childIdx = nodes.length;
      nodes.push(parsed.value);
      isMessage.push(false);
      parentIndices.push(msgIdx);
      childrenOf[msgIdx].push(childIdx);
      childrenOf.push([]);
      pos = parsed.nextPos;
      flags |= FLAG_CHILDREN_EXPECT_COMMA;
      flags &= ~FLAG_CHILDREN_AFTER_COMMA;
      stackFlags[top] = flags;
      continue;
    }

    if (c === 125) {
      if ((flags & FLAG_AFTER_COMMA) !== 0) {
        throw new InvalidExport();
      }
      if ((rawDepth > maxDepth || (flags & FLAG_HAS_CHILDREN) !== 0) && !isLibreChatMessage(msg)) {
        throw new ZipBombError(TOO_COMPLEX);
      }
      pos++;
      stackMsgs.pop();
      stackIndices.pop();
      stackRawDepths.pop();
      stackFlags.pop();
      continue;
    }

    if ((flags & FLAG_EXPECT_COMMA) !== 0) {
      if (c !== 44) {
        throw new InvalidExport();
      }
      pos++;
      flags &= ~FLAG_EXPECT_COMMA;
      flags |= FLAG_AFTER_COMMA;
      stackFlags[top] = flags;
      continue;
    }

    const keyParsed = parseJsonString(text, pos);
    const key = keyParsed.value;
    pos = skipWhitespace(text, keyParsed.nextPos);
    if (pos >= len || text.charCodeAt(pos) !== 58) {
      throw new InvalidExport();
    }
    pos = skipWhitespace(text, pos + 1);
    if (pos >= len) {
      throw new InvalidExport();
    }

    if (key === 'children' && text.charCodeAt(pos) === 91) {
      if ((flags & FLAG_HAS_CHILDREN) !== 0) {
        nodes.length = msgIdx + 1;
        isMessage.length = msgIdx + 1;
        parentIndices.length = msgIdx + 1;
        childrenOf.length = msgIdx + 1;
        childrenOf[msgIdx] = [];
      }
      setOwnProperty(msg, key, CHILDREN_SENTINEL);
      pos++;
      flags |= FLAG_HAS_CHILDREN | FLAG_IN_CHILDREN;
      flags &= ~(FLAG_CHILDREN_EXPECT_COMMA | FLAG_CHILDREN_AFTER_COMMA);
      stackFlags[top] = flags;
      continue;
    }

    if (key === 'children') {
      if ((flags & FLAG_HAS_CHILDREN) !== 0) {
        nodes.length = msgIdx + 1;
        isMessage.length = msgIdx + 1;
        parentIndices.length = msgIdx + 1;
        childrenOf.length = msgIdx + 1;
        childrenOf[msgIdx] = [];
        flags &= ~FLAG_HAS_CHILDREN;
      }
      const parsed = parseBoundedValue(text, pos, 3, maxDepth);
      setOwnProperty(msg, key, parsed.value);
      pos = parsed.nextPos;
      flags |= FLAG_EXPECT_COMMA;
      flags &= ~FLAG_AFTER_COMMA;
      stackFlags[top] = flags;
      continue;
    }

    const parsed = parseBoundedValue(text, pos, 3, maxDepth);
    setOwnProperty(msg, key, parsed.value);
    pos = parsed.nextPos;
    flags |= FLAG_EXPECT_COMMA;
    flags &= ~FLAG_AFTER_COMMA;
    stackFlags[top] = flags;
  }
}

function parseDeepLibreChatJson(text: string, limits: ConversationImportLimits): unknown {
  const maxDepth = limits.maxDepth;
  const len = text.length;
  let pos = skipWhitespace(text, 0);
  if (pos >= len || text.charCodeAt(pos) !== 123) {
    throw new ZipBombError(TOO_COMPLEX);
  }
  if (1 > maxDepth) {
    throw new ZipBombError(TOO_COMPLEX);
  }
  pos++;

  const root: Record<string, unknown> = {};
  const trees = new Map<string, ParsedTree>();
  let expectComma = false;
  let afterComma = false;

  for (;;) {
    pos = skipWhitespace(text, pos);
    if (pos >= len) {
      throw new InvalidExport();
    }
    const c = text.charCodeAt(pos);
    if (c === 125) {
      if (afterComma) {
        throw new InvalidExport();
      }
      pos++;
      break;
    }
    if (expectComma) {
      if (c !== 44) {
        throw new InvalidExport();
      }
      pos++;
      expectComma = false;
      afterComma = true;
      continue;
    }

    const keyParsed = parseJsonString(text, pos);
    const key = keyParsed.value;
    pos = skipWhitespace(text, keyParsed.nextPos);
    if (pos >= len || text.charCodeAt(pos) !== 58) {
      throw new InvalidExport();
    }
    pos = skipWhitespace(text, pos + 1);
    if (pos >= len) {
      throw new InvalidExport();
    }

    if ((key === 'messages' || key === 'messagesTree') && text.charCodeAt(pos) === 91) {
      const parsed = parseMessageTree(text, pos, maxDepth);
      trees.set(key, parsed.tree);
      setOwnProperty(root, key, parsed.tree.nodes);
      pos = parsed.nextPos;
    } else {
      trees.delete(key);
      const parsed = parseBoundedValue(text, pos, 1, maxDepth);
      setOwnProperty(root, key, parsed.value);
      pos = parsed.nextPos;
    }
    expectComma = true;
    afterComma = false;
  }

  pos = skipWhitespace(text, pos);
  if (pos !== len) {
    throw new InvalidExport();
  }

  if (
    typeof root.conversationId !== 'string' ||
    root.conversationId.length === 0 ||
    root.recursive !== true ||
    !Array.isArray(root.messagesTree ?? root.messages)
  ) {
    throw new ZipBombError(TOO_COMPLEX);
  }

  const digest = hashNestedLibreChatRoot(root, trees);
  for (const [key, tree] of trees) {
    setOwnProperty(root, key, finalizeFlatTree(tree));
  }
  root.recursive = false;
  precomputedDigests.set(root, digest);
  return root;
}

/**
 * Iteratively flattens a recursive LibreChat message tree into pre-order DFS order.
 * Rejects cyclic or aliased object references from in-memory callers.
 */
export function flattenLibreChatMessages(messages: readonly unknown[]): Record<string, unknown>[] {
  const flat: Record<string, unknown>[] = [];
  const visited = new Set<object>();
  const stackNodes: unknown[] = [];
  const stackParents: string[] = [];

  for (let i = messages.length - 1; i >= 0; i--) {
    stackNodes.push(messages[i]);
    stackParents.push(Constants.NO_PARENT);
  }

  while (stackNodes.length > 0) {
    const node = stackNodes.pop();
    const parentId = stackParents.pop() ?? Constants.NO_PARENT;
    if (!record(node)) {
      throw new ConversationImportError('Invalid LibreChat file format', 400);
    }
    if (visited.has(node)) {
      throw new ConversationImportError('Invalid LibreChat message tree', 400);
    }
    visited.add(node);
    if (node.children != null && !Array.isArray(node.children)) {
      throw new ConversationImportError('Invalid LibreChat file format', 400);
    }
    if (!hasMessageBody(node)) {
      if (Array.isArray(node.children) && node.children.length > 0) {
        for (let i = node.children.length - 1; i >= 0; i--) {
          stackNodes.push(node.children[i]);
          stackParents.push(parentId);
        }
      }
      continue;
    }

    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(node)) {
      if (key !== 'children') {
        setOwnProperty(copy, key, node[key]);
      }
    }
    copy.parentMessageId = parentId;
    copy.isUserSubmitted = true;
    flat.push(copy);

    if (Array.isArray(node.children) && node.children.length > 0) {
      const nextParent =
        typeof node.messageId === 'string' && node.messageId.length > 0 ? node.messageId : parentId;
      for (let i = node.children.length - 1; i >= 0; i--) {
        stackNodes.push(node.children[i]);
        stackParents.push(nextParent);
      }
    }
  }

  return flat;
}

/**
 * Extracts and validates the message list from a parsed LibreChat export,
 * flattening recursive `children` trees iteratively when `recursive` is set.
 */
export function extractLibreChatMessages(
  jsonData: Record<string, unknown>,
): Record<string, unknown>[] {
  const messagesToImport = jsonData.messagesTree ?? jsonData.messages;
  if (!Array.isArray(messagesToImport)) {
    throw new ConversationImportError('Invalid LibreChat file format', 400);
  }
  return jsonData.recursive
    ? flattenLibreChatMessages(messagesToImport)
    : (messagesToImport as Record<string, unknown>[]);
}

/**
 * Limits JSON structure before allocating the object graph or traversing message trees.
 * Deep `children` chains inside a recursive LibreChat export are parsed and flattened
 * iteratively so arbitrary-length conversations import within the node and size limits,
 * while all other nesting remains bounded by `limits.maxDepth`.
 */
export function parse(bytes: Buffer, limits: ConversationImportLimits): unknown {
  let quoted = false;
  let depth = 0;
  let maxSeenDepth = 0;
  let nodes = 0;
  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    if (quoted && ch === 92) {
      i++;
    } else if (ch === 34) {
      quoted = !quoted;
    } else if (!quoted) {
      if (ch === 91 || ch === 123) {
        depth++;
        nodes++;
        if (depth > maxSeenDepth) {
          maxSeenDepth = depth;
        }
      } else if (ch === 93 || ch === 125) {
        depth--;
      } else if (ch === 44) {
        nodes++;
      }
      if (nodes > limits.maxNodes) {
        throw new ZipBombError(TOO_COMPLEX);
      }
    }
  }

  if (maxSeenDepth > limits.maxDepth) {
    let first =
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    while (first < bytes.length && isJsonWhitespace(bytes[first])) {
      first++;
    }
    if (first >= bytes.length || bytes[first] !== 123) {
      throw new ZipBombError(TOO_COMPLEX);
    }
    return parseDeepLibreChatJson(decodeUtf8(bytes), limits);
  }

  try {
    return JSON.parse(decodeUtf8(bytes));
  } catch {
    throw new InvalidExport();
  }
}
