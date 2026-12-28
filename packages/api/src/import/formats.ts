import { randomUUID } from 'node:crypto';
import { EModelEndpoint, Constants } from 'librechat-data-provider';
import type { ConversationExportFormat } from 'librechat-data-provider';
import type { Archive } from './archive';
import { cloneLineage } from '~/conversations/lineage';
import { importDates } from '~/conversations/import';
import { InvalidExport, record } from './archive';

type Row = Record<string, unknown>;
export interface ConversationRecord {
  format: ConversationExportFormat;
  data: Row;
}

function* records(value: unknown): Generator<ConversationRecord> {
  if (Array.isArray(value)) {
    for (const data of value) {
      if (record(data) && record(data.mapping)) {
        yield { format: 'ChatGPT', data };
      } else if (record(data) && Array.isArray(data.chat_messages)) {
        yield { format: 'Claude', data };
      } else {
        throw new InvalidExport();
      }
    }
  } else if (record(value) && Array.isArray(value.conversations)) {
    for (const data of value.conversations) {
      if (!record(data) || !record(data.conversation) || !Array.isArray(data.responses)) {
        throw new InvalidExport();
      }
      yield { format: 'Grok', data };
    }
  } else if (
    record(value) &&
    value.conversationId &&
    Array.isArray(value.messagesTree ?? value.messages)
  ) {
    yield { format: 'LibreChat', data: value };
  } else if (record(value) && value.version && Array.isArray(value.history)) {
    for (const item of value.history) {
      if (!record(item) || !Array.isArray(item.messages)) {
        throw new InvalidExport();
      }
      yield { format: 'Chatbot UI', data: { version: value.version, history: [item] } };
    }
  } else {
    throw new InvalidExport();
  }
}

export async function* conversations(source: Archive): AsyncGenerator<ConversationRecord> {
  let format: ConversationExportFormat | undefined;
  for await (const shard of source.shards()) {
    for (const row of records(shard)) {
      source.signal.throwIfAborted();
      format ??= row.format;
      if (row.format !== format) {
        throw new InvalidExport();
      }
      yield row;
    }
  }
  if (!format) {
    throw new InvalidExport();
  }
}

function text(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function timestamp(value: unknown): Date | undefined {
  const raw = record(value) ? value.$date : value;
  const time = record(raw) ? Number(raw.$numberLong) : raw;
  if (typeof time !== 'string' && typeof time !== 'number') {
    return;
  }
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function claudeText(message: Row) {
  let body = '';
  let thinking = '';
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!record(part)) {
        continue;
      }
      if (part.type === 'text') {
        body += text(part.text);
      } else if (part.type === 'thinking') {
        thinking += text(part.thinking);
      }
    }
  }
  return { body: body || text(message.text), thinking };
}

/** Claude and Grok can list replies before their parents and include several retries. */
export function convertThread({ data, format }: ConversationRecord): {
  createdAt: Date;
  updatedAt: Date;
  title: string;
  endpoint: string;
  messages: Array<{
    messageId: string;
    parentMessageId: string;
    createdAt: Date;
    isCreatedByUser: boolean;
    sender: string;
    text: string;
    isUserSubmitted: boolean;
    content?: Array<{ type: string; think?: string; text?: string }>;
  }>;
} {
  const grok = format === 'Grok';
  const meta = grok && record(data.conversation) ? data.conversation : data;
  const items = grok ? data.responses : data.chat_messages;
  if (!Array.isArray(items)) {
    throw new InvalidExport();
  }
  const created = timestamp(grok ? meta.create_time : meta.created_at);
  const title = text(grok ? meta.title : meta.name);
  const messages = [];
  const parents = new Map<string, string>();
  const visible = new Set<string>();
  let previous: string = Constants.NO_PARENT;
  for (const item of items) {
    const message = grok && record(item) ? item.response : item;
    if (!record(message)) {
      throw new InvalidExport();
    }
    const messageId = text(grok ? message._id : message.uuid) || randomUUID();
    if (parents.has(messageId)) {
      throw new InvalidExport();
    }
    const parent = grok ? message.parent_response_id : message.parent_message_uuid;
    const parentMessageId = !grok && parent === undefined ? previous : text(parent);
    parents.set(messageId, parentMessageId);
    previous = messageId;
    const { body, thinking } = grok
      ? { body: text(message.message), thinking: '' }
      : claudeText(message);
    if (!body && !thinking) {
      continue;
    }
    visible.add(messageId);
    const isCreatedByUser = ['user', 'human'].includes(text(message.sender).toLowerCase());
    messages.push({
      messageId,
      parentMessageId,
      text: body,
      isCreatedByUser,
      sender: isCreatedByUser ? 'user' : format,
      isUserSubmitted: true,
      createdAt: timestamp(grok ? message.create_time : message.created_at) ?? created,
      ...(!isCreatedByUser &&
        thinking && {
          content: [
            { type: 'think', think: thinking },
            { type: 'text', text: body },
          ],
        }),
    });
  }
  // Bypass textless responses while keeping the surrounding branch intact.
  for (const message of messages) {
    const skipped = new Set<string>();
    let parent = message.parentMessageId;
    while (parent && !visible.has(parent) && !skipped.has(parent)) {
      skipped.add(parent);
      parent = parents.get(parent) ?? '';
    }
    message.parentMessageId = visible.has(parent) ? parent : Constants.NO_PARENT;
    for (const id of skipped) {
      parents.set(id, message.parentMessageId);
    }
  }
  const updated = timestamp(meta.updated_at);
  const dates = importDates(messages, {
    create_time: created && created.getTime() / 1000,
    update_time: updated && updated.getTime() / 1000,
  });
  const { entries } = cloneLineage(messages, () => randomUUID());
  return {
    ...dates,
    title,
    endpoint: grok ? EModelEndpoint.openAI : EModelEndpoint.anthropic,
    messages: entries.map(({ source, ...ids }) => ({ ...source, ...ids })),
  };
}
