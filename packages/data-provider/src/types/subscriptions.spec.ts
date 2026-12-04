import {
  SUBSCRIPTION_CAP_MAX,
  SUBSCRIPTION_EVENTS_MAX,
  SUBSCRIPTION_FILTER_MAX,
  subscriptionCreateSchema,
  subscriptionUpdateSchema,
  SUBSCRIPTION_ID_MAX_LENGTH,
  SUBSCRIPTION_WINDOW_MAX_MS,
  SUBSCRIPTION_EVENT_MAX_LENGTH,
  SUBSCRIPTION_FILTER_MAX_LENGTH,
  SUBSCRIPTION_PROMPT_MAX_LENGTH,
  typeHolds,
  isSubscriptionType,
  subscriptionTypesSchema,
  SUBSCRIPTION_TYPE_MAX_LENGTH,
  subscriptionFiltersSchema,
  subscriptionFilterKeys,
  SUBSCRIPTION_SHAPES,
  subscriptionActors,
} from './subscriptions';
import { connectionProviders } from './connections';

const base = {
  connection: 'conn_1',
  agentId: 'agent_1',
  events: ['pull_request.review'],
  prompt: 'Read the review.',
};

const accepts = (input: unknown) => subscriptionCreateSchema.safeParse(input).success;
const edits = (input: unknown) => subscriptionUpdateSchema.safeParse(input).success;

describe('subscriptionCreateSchema', () => {
  it('fills what a create may leave out, and leaves the actor rule to the deployment', () => {
    expect(subscriptionCreateSchema.parse(base)).toEqual({
      ...base,
      target: 'new',
      bots: false,
      enabled: true,
      watch: false,
    });
  });

  it('keeps every field that is sent', () => {
    const full = {
      ...base,
      filters: { repositories: ['octo/site'], branches: ['main'], labels: ['bug'] },
      target: 'new',
      actors: 'linked',
      bots: true,
      cap: { perHour: 5 },
      window: { ms: 60_000 },
      enabled: false,
      watch: true,
      group: { by: 'repository', only: true },
    };
    expect(subscriptionCreateSchema.parse(full)).toEqual(full);
  });

  it('leaves the grouping to the provider when a create does not say, and knows each one', () => {
    expect(subscriptionCreateSchema.parse(base).group).toBeUndefined();
    for (const by of ['item', 'event', 'repository', 'single']) {
      expect(accepts({ ...base, group: { by } })).toBe(true);
    }
    expect(accepts({ ...base, group: { by: 'branch' } })).toBe(false);
    expect(accepts({ ...base, group: { only: true } })).toBe(false);
    expect(accepts({ ...base, group: { by: 'item', key: '{{repo}}' } })).toBe(false);
  });

  it('offers each provider only the groupings its events name a key for, the default first', () => {
    expect(SUBSCRIPTION_SHAPES.github.groups).toEqual(['item', 'event', 'repository', 'single']);
    expect(SUBSCRIPTION_SHAPES.linear.groups?.[0]).toBe('item');
    // A webhook delivery is about no item and in no repository.
    expect(SUBSCRIPTION_SHAPES.webhook.groups).toEqual(['event', 'single']);
  });

  it('trims text and drops repeated entries', () => {
    const parsed = subscriptionCreateSchema.parse({
      connection: ' conn_1 ',
      agentId: ' agent_1 ',
      events: [' check_suite.completed ', 'check_suite.completed', 'pull_request.review'],
      prompt: '  Read the review.  ',
      filters: { repositories: [' octo/site ', 'octo/site'] },
    });
    expect(parsed.connection).toBe('conn_1');
    expect(parsed.agentId).toBe('agent_1');
    expect(parsed.events).toEqual(['check_suite.completed', 'pull_request.review']);
    expect(parsed.prompt).toBe('Read the review.');
    expect(parsed.filters).toEqual({ repositories: ['octo/site'] });
  });

  it.each(['connection', 'agentId', 'events', 'prompt'])('requires %s', (field) => {
    const { [field as keyof typeof base]: _omitted, ...rest } = base;
    expect(accepts(rest)).toBe(false);
  });

  it.each(['connection', 'agentId', 'prompt'])('refuses a blank %s', (field) => {
    expect(accepts({ ...base, [field]: '   ' })).toBe(false);
  });

  it('bounds the ids it refers to', () => {
    const longest = 'c'.repeat(SUBSCRIPTION_ID_MAX_LENGTH);
    expect(accepts({ ...base, connection: longest, agentId: longest })).toBe(true);
    expect(accepts({ ...base, connection: `${longest}c` })).toBe(false);
    expect(accepts({ ...base, agentId: `${longest}c` })).toBe(false);
  });

  it('bounds the event list and each entry', () => {
    const many = Array.from({ length: SUBSCRIPTION_EVENTS_MAX }, (_, index) => `event.${index}`);
    expect(accepts({ ...base, events: many })).toBe(true);
    expect(accepts({ ...base, events: [...many, 'event.more'] })).toBe(false);
    expect(accepts({ ...base, events: [] })).toBe(false);
    expect(accepts({ ...base, events: [' '] })).toBe(false);
    expect(accepts({ ...base, events: ['e'.repeat(SUBSCRIPTION_EVENT_MAX_LENGTH)] })).toBe(true);
    expect(accepts({ ...base, events: ['e'.repeat(SUBSCRIPTION_EVENT_MAX_LENGTH + 1)] })).toBe(
      false,
    );
  });

  it('bounds the prompt', () => {
    expect(accepts({ ...base, prompt: 'p'.repeat(SUBSCRIPTION_PROMPT_MAX_LENGTH) })).toBe(true);
    expect(accepts({ ...base, prompt: 'p'.repeat(SUBSCRIPTION_PROMPT_MAX_LENGTH + 1) })).toBe(
      false,
    );
  });

  it.each(['repositories', 'branches', 'labels'])('bounds the %s filter', (dimension) => {
    const many = Array.from({ length: SUBSCRIPTION_FILTER_MAX }, (_, index) => `value-${index}`);
    const filter = (values: string[]) => ({ ...base, filters: { [dimension]: values } });
    expect(accepts(filter(many))).toBe(true);
    expect(accepts(filter([...many, 'more']))).toBe(false);
    expect(accepts(filter([]))).toBe(false);
    expect(accepts(filter([' ']))).toBe(false);
    expect(accepts(filter(['v'.repeat(SUBSCRIPTION_FILTER_MAX_LENGTH)]))).toBe(true);
    expect(accepts(filter(['v'.repeat(SUBSCRIPTION_FILTER_MAX_LENGTH + 1)]))).toBe(false);
  });

  it('accepts only the actor rules and targets there are', () => {
    expect(accepts({ ...base, actors: 'write' })).toBe(true);
    expect(accepts({ ...base, actors: 'any' })).toBe(true);
    expect(accepts({ ...base, actors: 'everyone' })).toBe(false);
    expect(accepts({ ...base, target: 'item' })).toBe(false);
  });

  it('bounds the run cap and the window', () => {
    expect(accepts({ ...base, cap: { perHour: 1 } })).toBe(true);
    expect(accepts({ ...base, cap: { perHour: SUBSCRIPTION_CAP_MAX } })).toBe(true);
    expect(accepts({ ...base, cap: { perHour: 0 } })).toBe(false);
    expect(accepts({ ...base, cap: { perHour: SUBSCRIPTION_CAP_MAX + 1 } })).toBe(false);
    expect(accepts({ ...base, cap: { perHour: 1.5 } })).toBe(false);
    expect(accepts({ ...base, window: { ms: 0 } })).toBe(true);
    expect(accepts({ ...base, window: { ms: SUBSCRIPTION_WINDOW_MAX_MS } })).toBe(true);
    expect(accepts({ ...base, window: { ms: -1 } })).toBe(false);
    expect(accepts({ ...base, window: { ms: SUBSCRIPTION_WINDOW_MAX_MS + 1 } })).toBe(false);
    expect(accepts({ ...base, window: { ms: 0.5 } })).toBe(false);
  });

  it('refuses a field it does not know, at every level', () => {
    expect(accepts({ ...base, user: 'someone-else' })).toBe(false);
    expect(accepts({ ...base, revision: 9 })).toBe(false);
    expect(accepts({ ...base, filters: { projects: ['core'] } })).toBe(false);
    expect(accepts({ ...base, cap: { perHour: 1, perDay: 2 } })).toBe(false);
    expect(accepts({ ...base, window: { ms: 1, s: 2 } })).toBe(false);
  });
});

describe('conditions on a subscription', () => {
  const when = {
    match: 'all',
    rules: [{ field: 'labels', op: 'contains', value: 'needs-agent' }],
  } as const;

  it('stores conditions given on create, and leaves them out when none are given', () => {
    expect(subscriptionCreateSchema.parse({ ...base, when }).when).toEqual(when);
    expect(subscriptionCreateSchema.parse(base)).not.toHaveProperty('when');
    expect(accepts({ ...base, when: { match: 'all', rules: [{ field: 'nope', op: 'is' }] } })).toBe(
      false,
    );
  });

  it('replaces or clears them on an edit', () => {
    expect(subscriptionUpdateSchema.parse({ when })).toEqual({ when });
    expect(subscriptionUpdateSchema.parse({ when: null })).toEqual({ when: null });
    expect(edits({ when: { match: 'all', rules: [] } })).toBe(false);
  });
});

describe('teams and states', () => {
  it('accepts teams and states as filter dimensions, each a list of names', () => {
    expect(accepts({ ...base, filters: { teams: ['ENG'], states: ['In Review'] } })).toBe(true);
    expect(accepts({ ...base, filters: { teams: [] } })).toBe(false);
  });
});

describe('subscriptionUpdateSchema', () => {
  it('leaves a field that was not sent absent, so an edit cannot reset it', () => {
    expect(subscriptionUpdateSchema.parse({ prompt: 'New.' })).toEqual({ prompt: 'New.' });
    expect(subscriptionUpdateSchema.parse({ enabled: false, expectedRevision: 2 })).toEqual({
      enabled: false,
      expectedRevision: 2,
    });
  });

  it('clears a field that may be left out, and only such a field', () => {
    expect(
      subscriptionUpdateSchema.parse({ filters: null, cap: null, window: null, group: null }),
    ).toEqual({
      filters: null,
      cap: null,
      window: null,
      group: null,
    });
    expect(edits({ prompt: null })).toBe(false);
    expect(edits({ events: null })).toBe(false);
    expect(edits({ actors: null })).toBe(false);
  });

  it('keeps the bounds of a create', () => {
    expect(edits({ events: [] })).toBe(false);
    expect(edits({ prompt: ' ' })).toBe(false);
    expect(edits({ cap: { perHour: 0 } })).toBe(false);
    expect(edits({ window: { ms: -1 } })).toBe(false);
    expect(edits({ filters: { labels: [] } })).toBe(false);
    expect(edits({ actors: 'everyone' })).toBe(false);
  });

  it('does not move a subscription to another connection or agent', () => {
    expect(edits({ connection: 'conn_2' })).toBe(false);
    expect(edits({ agentId: 'agent_2' })).toBe(false);
  });

  it('refuses an edit that changes nothing', () => {
    expect(edits({})).toBe(false);
    expect(edits({ expectedRevision: 1 })).toBe(false);
    expect(edits({ prompt: undefined, expectedRevision: 1 })).toBe(false);
    expect(edits({ prompt: undefined, cap: null })).toBe(true);
  });

  it('takes the revision an edit was made from as a whole number from zero', () => {
    expect(edits({ bots: true, expectedRevision: 0 })).toBe(true);
    expect(edits({ bots: true, expectedRevision: -1 })).toBe(false);
    expect(edits({ bots: true, expectedRevision: 1.5 })).toBe(false);
  });
});

describe('the types dimension of a webhook subscription', () => {
  it.each(['invoice.paid', 'a', 'deploy/prod:failed', 'ALERT_FIRING-2', 'a'.repeat(128)])(
    'takes the name %s',
    (name) => {
      expect(isSubscriptionType(name)).toBe(true);
      expect(subscriptionTypesSchema.parse([name])).toEqual([name]);
    },
  );

  it.each([
    ['empty', ''],
    ['two words', 'invoice paid'],
    ['led by a full stop', '.paid'],
    ['markup', '<b>paid</b>'],
    ['over the length', 'a'.repeat(SUBSCRIPTION_TYPE_MAX_LENGTH + 1)],
  ])('refuses a name that is %s', (_, name) => {
    expect(isSubscriptionType(name)).toBe(false);
    expect(subscriptionTypesSchema.safeParse([name]).success).toBe(false);
  });

  it('is a name only when it is text', () => {
    for (const value of [7, null, undefined, {}, ['a.b']]) {
      expect(isSubscriptionType(value)).toBe(false);
    }
  });

  it("takes a name's beginning followed by an asterisk, and an asterisk nowhere else", () => {
    expect(subscriptionTypesSchema.parse(['invoice.*', 'a*'])).toEqual(['invoice.*', 'a*']);
    expect(subscriptionTypesSchema.parse([`${'a'.repeat(128)}*`])).toHaveLength(1);
    for (const entry of ['*', '*.paid', 'in*voice', 'invoice.**', `${'a'.repeat(129)}*`]) {
      expect(subscriptionTypesSchema.safeParse([entry]).success).toBe(false);
    }
  });

  it('trims entries, drops repeats, and is bounded like the other dimensions', () => {
    expect(subscriptionTypesSchema.parse([' a.b ', 'a.b', 'c.*'])).toEqual(['a.b', 'c.*']);
    expect(subscriptionTypesSchema.safeParse([]).success).toBe(false);
    const many = Array.from({ length: 51 }, (_, index) => `type.${index}`);
    expect(subscriptionTypesSchema.safeParse(many).success).toBe(false);
    expect(subscriptionTypesSchema.safeParse(many.slice(0, 50)).success).toBe(true);
  });

  it('is a key of the filters object, held to the same entries', () => {
    expect(subscriptionFiltersSchema.parse({ types: [' a.b ', 'a.b', 'c.*'] })).toEqual({
      types: ['a.b', 'c.*'],
    });
    expect(subscriptionFiltersSchema.safeParse({ types: [] }).success).toBe(false);
    expect(subscriptionFiltersSchema.safeParse({ types: ['a b'] }).success).toBe(false);
    expect(subscriptionFiltersSchema.safeParse({ kinds: ['a.b'] }).success).toBe(false);
  });
});

describe('typeHolds', () => {
  it('does not narrow when the dimension is left out', () => {
    expect(typeHolds(undefined, 'invoice.paid')).toBe(true);
    expect(typeHolds(undefined, undefined)).toBe(true);
  });

  it('needs a type to match once the dimension is given', () => {
    expect(typeHolds(['invoice.paid'], undefined)).toBe(false);
    expect(typeHolds(['invoice.*'], undefined)).toBe(false);
  });

  it('matches an exact name exactly, case included', () => {
    expect(typeHolds(['invoice.paid', 'user.created'], 'user.created')).toBe(true);
    expect(typeHolds(['invoice.paid'], 'invoice.paid.late')).toBe(false);
    expect(typeHolds(['invoice.paid'], 'invoice')).toBe(false);
    expect(typeHolds(['invoice.paid'], 'Invoice.Paid')).toBe(false);
  });

  it('matches every name that starts as a prefix entry does', () => {
    expect(typeHolds(['invoice.*'], 'invoice.paid')).toBe(true);
    expect(typeHolds(['invoice.*'], 'invoice.')).toBe(true);
    expect(typeHolds(['invoice.*'], 'invoice')).toBe(false);
    expect(typeHolds(['invoice.*'], 'my.invoice.paid')).toBe(false);
    expect(typeHolds(['user.created', 'invoice.*'], 'invoice.refunded')).toBe(true);
  });
});

describe('what each provider lets a subscription set', () => {
  it('lists every filter dimension the schema has, once', () => {
    expect([...subscriptionFilterKeys].sort()).toEqual(
      Object.keys(subscriptionFiltersSchema.shape).sort(),
    );
  });

  it('names a shape for every provider, made only of real dimensions and rules', () => {
    for (const provider of connectionProviders) {
      const shape = SUBSCRIPTION_SHAPES[provider];
      expect(shape).toBeDefined();
      expect(shape.filters.every((key) => subscriptionFilterKeys.includes(key))).toBe(true);
      expect(shape.actors.length).toBeGreaterThan(0);
      expect(shape.actors.every((rule) => subscriptionActors.includes(rule))).toBe(true);
    }
  });

  it("keeps a webhook source's subscription to the sender's types, anyone, and nothing else", () => {
    expect(SUBSCRIPTION_SHAPES.webhook).toEqual({
      filters: ['types'],
      groups: ['event', 'single'],
      actors: ['any'],
      bots: false,
      window: false,
      codeWorkspaces: true,
      watch: false,
      conditions: true,
      // A delivery came from no item, so there is nowhere to post an answer back.
      reply: false,
    });
  });

  it('filters a Linear subscription on teams, labels and states, and lets in full members or anyone', () => {
    expect(SUBSCRIPTION_SHAPES.linear).toEqual({
      filters: ['teams', 'labels', 'states'],
      groups: ['item', 'event', 'repository', 'single'],
      actors: ['write', 'any'],
      bots: true,
      window: false,
      codeWorkspaces: true,
      watch: false,
      conditions: true,
      reply: true,
    });
    expect(SUBSCRIPTION_SHAPES.github.filters).not.toContain('teams');
    expect(SUBSCRIPTION_SHAPES.github.filters).not.toContain('states');
  });
});
