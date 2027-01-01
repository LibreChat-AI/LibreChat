import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IMessage } from '..';
import { createModels } from '../models';

let server: InstanceType<typeof MongoMemoryServer>;
let Message: mongoose.Model<IMessage>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  Message = createModels(mongoose).Message as mongoose.Model<IMessage>;
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60_000);

const detail = {
  repo: 'acme/widgets',
  number: 17,
  actor: 'octocat',
  bot: false,
  url: 'https://github.com/acme/widgets/pull/17#pullrequestreview-1',
  title: 'Add the widget',
  state: 'approved',
  text: 'Looks good to me.',
  sha: 'abc1234def5678',
  branch: 'main',
  labels: ['ready'],
  key: 'github:pr:4242#17',
};

async function stored(messageId: string) {
  return Message.findOne({ messageId }).select('+trigger').lean();
}

describe("a message's trigger detail", () => {
  it('keeps the other events a turn answers, each with its type and time', async () => {
    const more = [
      {
        type: 'github.pull_request_review_comment.created',
        occurredAt: '2025-11-24T15:59:00.000Z',
        actor: 'hubot',
        repo: 'acme/other',
        number: 57,
        kind: 'issue' as const,
        bot: true,
        text: 'Earlier note.',
        labels: ['ready'],
      },
      {
        type: 'github.issue_comment.created',
        occurredAt: '2025-11-24T16:01:00.000Z',
        actor: 'mona',
        url: 'https://github.com/acme/widgets/pull/17#issuecomment-2',
        text: 'Later comment.',
      },
    ];
    await Message.create({
      messageId: 'gathered',
      conversationId: 'convo-1',
      user: 'user-1',
      trigger: {
        event: { type: 'github.pull_request_review.submitted', occurredAt: '2025-11-24T16:00:00Z' },
        subject: { kind: 'subscription', id: 'sub_1' },
        detail: { ...detail, more },
      },
    });
    const row = await stored('gathered');
    expect(row?.trigger?.detail).toEqual({
      ...detail,
      more: more.map((event) => ({ ...event, occurredAt: new Date(event.occurredAt) })),
    });
  });

  it('stores a single event with no list at all', async () => {
    await Message.create({
      messageId: 'single',
      conversationId: 'convo-1',
      user: 'user-1',
      trigger: {
        event: { type: 'github.issue_comment.created', occurredAt: '2025-11-24T16:00:00Z' },
        subject: { kind: 'subscription', id: 'sub_1' },
        detail,
      },
    });
    const row = await stored('single');
    expect(row?.trigger?.detail).toEqual(detail);
    expect(row?.trigger?.detail).not.toHaveProperty('more');
  });

  it('keeps that the repository and number name an issue', async () => {
    const issue = {
      ...detail,
      kind: 'issue' as const,
      number: 57,
      url: 'https://github.com/acme/widgets/issues/57',
    };
    await Message.create({
      messageId: 'issue',
      conversationId: 'convo-1',
      user: 'user-1',
      trigger: {
        event: { type: 'github.issues.opened', occurredAt: '2025-11-24T16:00:00Z' },
        subject: { kind: 'subscription', id: 'sub_1' },
        detail: issue,
      },
    });
    const row = await stored('issue');
    expect(row?.trigger?.detail).toEqual(issue);
  });

  it('refuses another event that names no type, time or account', async () => {
    for (const broken of [
      { occurredAt: '2025-11-24T16:01:00.000Z', actor: 'mona' },
      { type: 'github.issue_comment.created', actor: 'mona' },
      { type: 'github.issue_comment.created', occurredAt: '2025-11-24T16:01:00.000Z' },
    ]) {
      await expect(
        Message.create({
          messageId: `broken-${Object.keys(broken).join('-')}`,
          conversationId: 'convo-1',
          user: 'user-1',
          trigger: {
            event: { type: 'github.issue_comment.created', occurredAt: '2025-11-24T16:00:00Z' },
            detail: { ...detail, more: [broken] },
          },
        }),
      ).rejects.toThrow(/more/);
    }
  });
});

describe("a message's trigger notice", () => {
  it('keeps what a sender posted for an event about no item, and nothing else', async () => {
    await Message.create({
      messageId: 'posted',
      conversationId: 'convo-1',
      user: 'user-1',
      trigger: {
        event: { type: 'webhook.received', occurredAt: '2026-11-30T10:00:00Z' },
        subject: { kind: 'subscription', id: 'sub_1' },
        notice: { kind: 'invoice.paid', text: '{"type":"invoice.paid"}', bytes: 23, extra: 'x' },
      },
    });
    const row = await stored('posted');
    expect(row?.trigger?.notice).toEqual({
      kind: 'invoice.paid',
      text: '{"type":"invoice.paid"}',
      bytes: 23,
    });
    expect(row?.trigger).not.toHaveProperty('detail');
  });
});
