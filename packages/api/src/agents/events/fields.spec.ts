import { createHmac } from 'node:crypto';
import { AGENT_EVENT_TYPES, eventFields } from 'librechat-data-provider';
import type { AgentEventType } from 'librechat-data-provider';
import type { Payload } from './fixtures.helper';
import type { Occurrence } from './catalog';
import {
  LABELS,
  REPOSITORY_ID,
  pullRequestClosed,
  reviewSubmitted,
  checkSuiteCompleted,
  issueCommentCreated,
  reviewCommentCreated,
} from './fixtures.helper';
import { issueCreated, issueUpdated, commentCreated } from './linear/fixtures.helper';
import { PREFIX, mint } from './webhook/secret';
import { catalog, normalize } from './catalog';
import { check } from './webhook/verify';
import { read } from './webhook/read';
import { fields } from './fields';

function github(type: AgentEventType, body: Payload): Occurrence {
  const outcome = normalize('github', catalog[type].event, body);
  if (!outcome.ok) throw new Error(`fixture did not read: ${JSON.stringify(outcome.error)}`);
  return outcome.value[0];
}

function linear(body: Payload): Occurrence {
  const outcome = normalize('linear', '', body);
  if (!outcome.ok) throw new Error(`fixture did not read: ${JSON.stringify(outcome.error)}`);
  return outcome.value[0];
}

/** A webhook delivery as the source reads it once its signature has passed. */
function webhook(body: string): Occurrence {
  const secret = mint();
  const raw = new TextEncoder().encode(body);
  const key = Buffer.from(secret.slice(PREFIX.length), 'base64');
  const signature = createHmac('sha256', key).update('msg_1.1674087231.').update(raw).digest();
  const passed = check(
    {
      body: raw,
      headers: {
        'webhook-id': 'msg_1',
        'webhook-timestamp': '1674087231',
        'webhook-signature': `v1,${signature.toString('base64')}`,
      },
    },
    [secret],
    { now: 1674087231_000 },
  );
  if (!passed.ok) throw new Error('the fixture did not verify');
  const outcome = read(passed.value);
  if (!outcome.ok) throw new Error('the fixture did not read');
  return {
    ...outcome.value,
    item: { provider: 'webhook', kind: 'delivery', id: 'msg_1' },
  } as Occurrence;
}

describe('fields', () => {
  it("reads a review's fields as the catalog normalized them", () => {
    expect(fields(github('github.pull_request_review.submitted', reviewSubmitted()))).toEqual({
      repo: 'example-org/widgets',
      number: 42,
      actor: 'example-reviewer',
      bot: false,
      url: expect.stringMatching(/^https:\/\//),
      title: 'Add a retry to the widget loader',
      labels: LABELS,
      base: 'main',
      sha: expect.any(String),
      'review.state': 'changes_requested',
      body: 'The retry count should come from config.',
      'actor.association': expect.any(String),
    });
  });

  it("names a check suite's conclusion as its own field, and never a review's state", () => {
    const values = fields(github('github.check_suite.completed', checkSuiteCompleted()));
    expect(values['check.conclusion']).toBe('failure');
    expect(values).not.toHaveProperty('review.state');
    expect(values).not.toHaveProperty('state');
    expect(values).not.toHaveProperty('labels');
    expect(values.number).toBe(42);
  });

  it('reads how a closed pull request was closed', () => {
    const values = fields(github('github.pull_request.closed', pullRequestClosed()));
    expect(['merged', 'closed']).toContain(values.outcome);
    expect(values).not.toHaveProperty('check.conclusion');
  });

  it('leaves out what a comment does not carry', () => {
    const talk = fields(github('github.issue_comment.created', issueCommentCreated()));
    expect(talk).not.toHaveProperty('base');
    expect(talk.repo).toBe('example-org/widgets');
    const inline = fields(
      github('github.pull_request_review_comment.created', reviewCommentCreated()),
    );
    expect(inline.base).toBe('main');
  });

  it("reads a Linear issue's identifier, team, state and labels", () => {
    const created = linear(issueCreated());
    const values = fields(created);
    expect(values.identifier).toBe(created.label);
    expect(values.team).toBe(created.team?.key ?? created.team?.id);
    expect(values.state).toBe(created.state);
    expect(values.actor).toBe(created.actor?.login);
    expect(values).not.toHaveProperty('repo');
    expect(fields(linear(issueUpdated()))).not.toHaveProperty('body');
    expect(fields(linear(commentCreated())).body).toBeDefined();
  });

  it("reads a webhook delivery's own type, its body as sent, and its size", () => {
    const body = '{"type":"invoice.paid","data":{"title":"anything"}}';
    expect(fields(webhook(body))).toEqual({ type: 'invoice.paid', body, bytes: body.length });
  });

  it('reads only fields the catalog lists for the event type', () => {
    const event = github('github.pull_request_review.submitted', reviewSubmitted());
    const listed = eventFields(event.type).map((entry) => entry.name);
    for (const name of Object.keys(fields(event))) {
      expect(listed).toContain(name);
    }
    expect(event.repo?.id).toBe(REPOSITORY_ID);
  });

  it('has a reader for every field the catalog lists, so none reads as absent by omission', () => {
    /** An event that fills every property an event can carry. */
    const full: Occurrence = {
      type: 'github.pull_request_review.submitted',
      item: { provider: 'github', kind: 'pr', repo: REPOSITORY_ID, number: 7 },
      actor: { login: 'someone', bot: false, association: 'member' },
      repo: { id: REPOSITORY_ID, name: 'example-org/widgets' },
      label: 'ENG-1',
      team: { id: 'team-id', key: 'ENG' },
      occurredAt: 1,
      title: 'A title',
      state: 'approved',
      url: 'https://example.com/x',
      text: 'Some text.',
      sha: 'a'.repeat(40),
      branch: 'main',
      labels: ['one'],
      kind: 'invoice.paid',
      bytes: 10,
    };
    for (const type of AGENT_EVENT_TYPES) {
      const read = Object.keys(fields({ ...full, type })).sort();
      expect(read).toEqual(
        eventFields(type)
          .map((entry) => entry.name)
          .sort(),
      );
    }
  });
});
