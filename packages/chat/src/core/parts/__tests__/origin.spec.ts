import type { TMessage } from 'librechat-data-provider';
import { hasEventOrigin, parseEventOrigin, parsePostedOrigin } from '../origin';

type Row = Pick<TMessage, 'isCreatedByUser' | 'isUserSubmitted' | 'trigger'>;

const detail = {
  repo: 'acme/widgets',
  number: 17,
  actor: 'octocat',
  url: 'https://github.com/acme/widgets/pull/17#pullrequestreview-1',
  title: 'Add the widget',
  text: 'Looks good to me.',
};

function row(overrides: Partial<Row> = {}, kind = 'subscription'): Row {
  return {
    isCreatedByUser: true,
    trigger: {
      event: {
        type: 'github.pull_request_review.submitted',
        occurredAt: '2025-11-24T16:00:00.000Z',
      },
      subject: { kind, id: 'sub_1' },
      detail,
    },
    ...overrides,
  };
}

describe('parseEventOrigin', () => {
  it('reads the event, the pull request, the link and the account', () => {
    expect(parseEventOrigin(row())).toEqual({
      type: 'github.pull_request_review.submitted',
      item: 'acme/widgets#17',
      pull: true,
      actor: 'octocat',
      at: '2025-11-24T16:00:00.000Z',
      subscription: 'sub_1',
      url: 'https://github.com/acme/widgets/pull/17#pullrequestreview-1',
    });
  });

  it('reads a GitHub issue by its number in the repository, not as a pull request', () => {
    const trigger = {
      event: { type: 'github.issues.opened', occurredAt: '2026-12-02T10:00:00.000Z' },
      subject: { kind: 'subscription', id: 'sub_1' },
      detail: { ...detail, number: 57, kind: 'issue' as const },
    };
    expect(parseEventOrigin(row({ trigger }))).toMatchObject({
      type: 'github.issues.opened',
      item: 'acme/widgets#57',
      pull: false,
    });
  });

  it("reads another provider's item as that provider spells it", () => {
    const trigger = {
      event: { type: 'linear.issue.create', occurredAt: '2026-11-30T10:00:00.000Z' },
      subject: { kind: 'subscription', id: 'sub_1' },
      detail: {
        item: 'ENG-123',
        actor: 'Example Member',
        url: 'https://linear.app/x/issue/ENG-123',
      },
    };
    expect(parseEventOrigin(row({ trigger }))).toEqual({
      type: 'linear.issue.create',
      item: 'ENG-123',
      pull: false,
      actor: 'Example Member',
      at: '2026-11-30T10:00:00.000Z',
      subscription: 'sub_1',
      url: 'https://linear.app/x/issue/ENG-123',
    });
  });

  it('shows nothing for a detail that names neither a pull request nor an item', () => {
    const trigger = { ...row().trigger!, detail: { actor: 'someone' } };
    expect(parseEventOrigin(row({ trigger }))).toBeNull();
  });

  it('carries none of the text the event authors wrote', () => {
    const origin = parseEventOrigin(row());
    expect(JSON.stringify(origin)).not.toContain('Add the widget');
    expect(JSON.stringify(origin)).not.toContain('Looks good');
  });

  it('counts the events of a turn that answers several, and carries none of their text', () => {
    const more = [1, 2].map((second) => ({
      type: 'github.issue_comment.created',
      occurredAt: `2025-11-24T16:00:0${second}.000Z`,
      actor: 'mona',
      text: 'Another comment.',
    }));
    const origin = parseEventOrigin(
      row({ trigger: { ...row().trigger!, detail: { ...detail, more } } }),
    );
    expect(origin).toMatchObject({ item: 'acme/widgets#17', pull: true, count: 3 });
    expect(JSON.stringify(origin)).not.toContain('Another comment');
    expect(JSON.stringify(origin)).not.toContain('mona');
  });

  it('counts nothing for a single event', () => {
    expect(parseEventOrigin(row())).not.toHaveProperty('count');
    const empty = row({ trigger: { ...row().trigger!, detail: { ...detail, more: [] } } });
    expect(parseEventOrigin(empty)).not.toHaveProperty('count');
  });

  it('links only a plain web address', () => {
    const unsafe = row({
      trigger: { ...row().trigger!, detail: { ...detail, url: 'javascript:alert(1)' } },
    });
    expect(parseEventOrigin(unsafe)).not.toHaveProperty('url');
  });

  it('is null for a message an event subscription did not start', () => {
    expect(parseEventOrigin(undefined)).toBeNull();
    expect(parseEventOrigin(row({ isCreatedByUser: false }))).toBeNull();
    expect(parseEventOrigin(row({ isUserSubmitted: true }))).toBeNull();
    expect(parseEventOrigin(row({}, 'schedule'))).toBeNull();
    expect(parseEventOrigin(row({ trigger: { ...row().trigger!, detail: undefined } }))).toBeNull();
    expect(parseEventOrigin({ isCreatedByUser: true })).toBeNull();
  });
});

describe('parsePostedOrigin', () => {
  const posted = (
    notice: { kind?: string; text?: string; bytes?: number },
    overrides: Partial<Row> = {},
    kind = 'subscription',
  ): Row => ({
    isCreatedByUser: true,
    trigger: {
      event: { type: 'webhook.received', occurredAt: '2026-11-30T10:00:00.000Z' },
      subject: { kind, id: 'sub_1' },
      notice,
    },
    ...overrides,
  });

  it("names the event's type and the sender's own name for it", () => {
    expect(parsePostedOrigin(posted({ kind: 'invoice.paid', text: 'BODY', bytes: 4 }))).toEqual({
      type: 'webhook.received',
      kind: 'invoice.paid',
      at: '2026-11-30T10:00:00.000Z',
      subscription: 'sub_1',
    });
    expect(parsePostedOrigin(posted({ bytes: 4 }))).toEqual({
      type: 'webhook.received',
      at: '2026-11-30T10:00:00.000Z',
      subscription: 'sub_1',
    });
  });

  it('has none for a message a subscription did not start, or one about a pull request', () => {
    expect(parsePostedOrigin(undefined)).toBeNull();
    expect(parsePostedOrigin(posted({ bytes: 1 }, { isCreatedByUser: false }))).toBeNull();
    expect(parsePostedOrigin(posted({ bytes: 1 }, { isUserSubmitted: true }))).toBeNull();
    expect(parsePostedOrigin(posted({ bytes: 1 }, {}, 'schedule'))).toBeNull();
    expect(parsePostedOrigin(row())).toBeNull();
    // A turn about a pull request shows that origin, even beside a notice.
    const both = row();
    expect(
      parsePostedOrigin({ ...both, trigger: { ...both.trigger!, notice: { bytes: 1 } } }),
    ).toBeNull();
  });
});

describe('hasEventOrigin', () => {
  it('holds for a turn about a pull request or about no item, and for nothing else', () => {
    expect(hasEventOrigin(row())).toBe(true);
    const event = { type: 'webhook.received', occurredAt: '2026-11-30T10:00:00.000Z' };
    const subject = { kind: 'subscription', id: 'sub_1' };
    expect(
      hasEventOrigin({ isCreatedByUser: true, trigger: { event, subject, notice: { bytes: 0 } } }),
    ).toBe(true);
    expect(hasEventOrigin({ isCreatedByUser: true, trigger: { event, subject } })).toBe(false);
    expect(hasEventOrigin({ isCreatedByUser: true })).toBe(false);
  });

  it('agrees with the card, so a row never hides its body for a card that draws nothing', () => {
    expect(hasEventOrigin(row({}, 'schedule'))).toBe(false);
    expect(hasEventOrigin(row({ isUserSubmitted: true }))).toBe(false);
    expect(hasEventOrigin(row({ isCreatedByUser: false }))).toBe(false);
    const event = { type: 'webhook.received', occurredAt: '2026-11-30T10:00:00.000Z' };
    expect(
      hasEventOrigin({ isCreatedByUser: true, trigger: { event, notice: { bytes: 0 } } }),
    ).toBe(false);
  });
});
