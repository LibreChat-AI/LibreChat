import { createHmac } from 'node:crypto';
import type { Inbound } from '../provider';

/**
 * Linear webhook payloads for specs. NONE of these was captured from a real delivery: no
 * Linear application exists for this deployment yet. Each is built by hand from Linear's
 * developer pages (webhooks, agent interaction, best practices) and from the webhook payload
 * types in Linear's published GraphQL schema (`EntityWebhookPayload`, `IssueWebhookPayload`,
 * `CommentWebhookPayload`, `AgentSessionEventWebhookPayload`, `AgentSessionWebhookPayload`,
 * `AgentActivityWebhookPayload`, `OAuthAppWebhookPayload`,
 * `AppUserTeamAccessChangedWebhookPayload`), as read on 2026-11-30. Every person, team,
 * workspace and id is invented. The payloads carry more than the catalog reads, so a spec can
 * show that nothing outside the named fields is copied.
 *
 * Taken from documentation alone and to be confirmed against a real delivery:
 * - the spelling of `actor.type` for anything but a user. The pages show `"user"`; an OAuth
 *   client, an integration and an external user are named in the schema but no example gives
 *   their `type` strings, so the ones here are guesses and the reader matches them loosely.
 * - that a comment the app posts arrives with the app's user id as `data.userId`.
 * - the shape of a prompt activity's `content` (`{ type: 'prompt', body }`).
 */

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Payload = { [key: string]: Json };

export const SECRET = 'lin-webhook-secret-for-specs';
export const SENT_AT = 1_796_040_000_000;

export const WORKSPACE = 'dc844923-f9a4-40a3-825c-dea7747e57d6';
export const WEBHOOK = '000042e3-d123-4980-b49f-8e140eef9329';
export const CLIENT = '2b6b0c7e-51d5-4c1b-9d50-1c1f6a2d7e11';
export const APP_USER = '6f0f2f0a-3c1d-4f0e-8a55-0d9a4d1b7c22';
export const MEMBER = 'b5ea5f1f-8adc-4f52-b4bd-ab4e84cf51ba';
export const TEAM = '72b2a2dc-6f4f-4423-9d34-24b5bd10634a';
export const ISSUE = '539068e2-ae88-4d09-bd75-22eb4a59612f';
export const COMMENT = '2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9';
export const SESSION = '8c2f7d7e-1a4b-4d6f-9c33-5e1b0a7f4d90';
export const ACTIVITY = 'e3a1b2c4-5d6f-4a7b-8c9d-0e1f2a3b4c5d';

const HOST = 'https://linear.app/example';

export function member(id = MEMBER, name = 'Example Member'): Payload {
  return {
    id,
    type: 'user',
    name,
    email: 'member@example.com',
    url: `${HOST}/profiles/member`,
  };
}

/** A user as it appears inside another entity, where Linear sends no `type`. */
export function child(id = MEMBER, name = 'Example Member'): Payload {
  return {
    id,
    name,
    email: 'member@example.com',
    avatarUrl: 'https://public.linear.app/avatars/member.png',
    url: `${HOST}/profiles/member`,
  };
}

export function teamOf(id = TEAM): Payload {
  return { id, key: 'ENG', name: 'Engineering' };
}

function label(name: string, id: string): Payload {
  return { id, name, color: '#ededed', parentId: null };
}

/** The issue as a data change carries it. */
export function issueData(overrides: Payload = {}): Payload {
  return {
    id: ISSUE,
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
    archivedAt: null,
    number: 123,
    identifier: 'ENG-123',
    title: 'Fix accessibility on checkout page',
    description: 'Make it screen-reader friendly.',
    descriptionData: '{"type":"doc"}',
    priority: 2,
    priorityLabel: 'High',
    botActor: null,
    creatorId: MEMBER,
    assigneeId: MEMBER,
    delegateId: null,
    teamId: TEAM,
    team: teamOf(),
    stateId: '0f4a1c9e-7b21-4a6f-8d3e-2c5b9e7a1f44',
    state: {
      id: '0f4a1c9e-7b21-4a6f-8d3e-2c5b9e7a1f44',
      name: 'In Progress',
      type: 'started',
      color: '#f2c94c',
    },
    labelIds: ['1d7c2a90-64f3-4c58-9b0e-7e5a3f1d2c66', '9a3e5b17-2c84-4f6d-a1b0-4d8c6e2f7a55'],
    labels: [
      label('bug', '1d7c2a90-64f3-4c58-9b0e-7e5a3f1d2c66'),
      label('a11y', '9a3e5b17-2c84-4f6d-a1b0-4d8c6e2f7a55'),
    ],
    subscriberIds: [MEMBER],
    previousIdentifiers: [],
    reactionData: {},
    url: `${HOST}/issue/ENG-123/fix-accessibility-on-checkout-page`,
    ...overrides,
  };
}

function envelope(type: string, action: string, rest: Payload): Payload {
  return {
    action,
    type,
    createdAt: '2026-11-30T10:00:01.000Z',
    organizationId: WORKSPACE,
    webhookTimestamp: SENT_AT,
    webhookId: WEBHOOK,
    ...rest,
  };
}

export function issueCreated(data: Payload = {}, rest: Payload = {}): Payload {
  const issue = issueData(data);
  return envelope('Issue', 'create', {
    actor: member(),
    data: issue,
    url: issue.url,
    ...rest,
  });
}

export function issueUpdated(data: Payload = {}, rest: Payload = {}): Payload {
  const issue = issueData({ updatedAt: '2026-11-30T11:30:00.000Z', ...data });
  return envelope('Issue', 'update', {
    actor: member(),
    data: issue,
    url: issue.url,
    updatedFrom: { updatedAt: '2026-11-30T10:00:00.000Z', stateId: 'previous', title: 'Old title' },
    ...rest,
  });
}

export function commentCreated(data: Payload = {}, rest: Payload = {}): Payload {
  return envelope('Comment', 'create', {
    actor: member(),
    data: {
      id: COMMENT,
      createdAt: '2026-11-30T10:05:00.000Z',
      updatedAt: '2026-11-30T10:05:00.000Z',
      archivedAt: null,
      body: 'Indeed, I think this is definitely an improvement over the previous version.',
      botActor: null,
      issueId: ISSUE,
      issue: {
        id: ISSUE,
        identifier: 'ENG-123',
        title: 'Fix accessibility on checkout page',
        teamId: TEAM,
        team: teamOf(),
        url: `${HOST}/issue/ENG-123/fix-accessibility-on-checkout-page`,
      },
      userId: MEMBER,
      user: child(),
      reactionData: {},
      ...data,
    },
    url: `${HOST}/issue/ENG-123/fix-accessibility-on-checkout-page#comment-${COMMENT}`,
    ...rest,
  });
}

export function agentSession(overrides: Payload = {}): Payload {
  return {
    id: SESSION,
    createdAt: '2026-11-30T10:10:00.000Z',
    updatedAt: '2026-11-30T10:10:00.000Z',
    archivedAt: null,
    appUserId: APP_USER,
    organizationId: WORKSPACE,
    creatorId: MEMBER,
    creator: child(),
    issueId: ISSUE,
    issue: {
      id: ISSUE,
      identifier: 'ENG-123',
      title: 'Fix accessibility on checkout page',
      description: 'Make it screen-reader friendly.',
      teamId: TEAM,
      team: teamOf(),
      url: `${HOST}/issue/ENG-123/fix-accessibility-on-checkout-page`,
    },
    commentId: COMMENT,
    comment: { id: COMMENT, body: '@agent Please implement this', issueId: ISSUE, userId: MEMBER },
    status: 'pending',
    type: 'commentThread',
    url: `${HOST}/issue/ENG-123/fix-accessibility-on-checkout-page#agent-session-${SESSION.slice(0, 8)}`,
    ...overrides,
  };
}

export const PROMPT_CONTEXT = [
  '<issue identifier="ENG-123">',
  '<title>Fix accessibility on checkout page</title>',
  '<description>Make it screen-reader friendly</description>',
  '<team name="Engineering"/>',
  '<label>bug</label>',
  '</issue>',
  '',
  `<primary-directive-thread comment-id="${COMMENT}"><comment author="Example Member" created-at="2026-11-30 10:10:00">Please implement this</comment></primary-directive-thread>`,
].join('\n');

export function sessionCreated(session: Payload = {}, rest: Payload = {}): Payload {
  return envelope('AgentSessionEvent', 'created', {
    appUserId: APP_USER,
    oauthClientId: CLIENT,
    agentSession: agentSession(session),
    promptContext: PROMPT_CONTEXT,
    previousComments: [],
    guidance: [],
    ...rest,
  });
}

export function sessionPrompted(activity: Payload = {}, rest: Payload = {}): Payload {
  return envelope('AgentSessionEvent', 'prompted', {
    appUserId: APP_USER,
    oauthClientId: CLIENT,
    agentSession: agentSession({ status: 'active' }),
    agentActivity: {
      id: ACTIVITY,
      createdAt: '2026-11-30T10:20:00.000Z',
      updatedAt: '2026-11-30T10:20:00.000Z',
      archivedAt: null,
      agentSessionId: SESSION,
      content: { type: 'prompt', body: 'Also cover the payment form, please.' },
      signal: null,
      signalMetadata: null,
      sourceCommentId: null,
      userId: MEMBER,
      user: child(),
      ...activity,
    },
    ...rest,
  });
}

export function appRevoked(rest: Payload = {}): Payload {
  return envelope('OAuthApp', 'revoked', { oauthClientId: CLIENT, ...rest });
}

export function accessChanged(rest: Payload = {}): Payload {
  return envelope('PermissionChange', 'teamAccessChanged', {
    oauthClientId: CLIENT,
    appUserId: APP_USER,
    canAccessAllPublicTeams: false,
    addedTeamIds: [TEAM],
    removedTeamIds: [],
    ...rest,
  });
}

/** The delivery Linear would post for `payload`: its bytes, and the headers its pages list. */
export function signed(
  payload: Payload | string,
  options: { secret?: string; headers?: Record<string, string | string[] | undefined> } = {},
): Inbound {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = new TextEncoder().encode(text);
  const signature = createHmac('sha256', options.secret ?? SECRET)
    .update(body)
    .digest('hex');
  const type = typeof payload === 'string' ? 'Issue' : String(payload.type ?? 'Issue');
  return {
    body,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'linear-delivery': '234d1a4e-b617-4388-90fe-adc3633d6b72',
      'linear-event': type,
      'linear-signature': signature,
      'linear-timestamp': String(SENT_AT),
      'user-agent': 'Linear-Webhook',
      ...options.headers,
    },
  };
}
