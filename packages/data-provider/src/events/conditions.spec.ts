import type { SubscriptionRule, SubscriptionWhen } from './fields';
import {
  ruleFits,
  testable,
  whenFits,
  placeable,
  providerFields,
  refusedPlaceholders,
  ruleHolds,
  failedRule,
  fieldNamed,
  eventFields,
  globMatches,
  CONDITION_OPS,
  SUBSCRIPTION_RULES_MAX,
  subscriptionWhenSchema,
} from './fields';
import { AGENT_EVENT_TYPES } from '../types/eventTypes';

const REVIEW = 'github.pull_request_review.submitted';
const CHECKS = 'github.check_suite.completed';

describe('the field catalog, as conditions read it', () => {
  it('gives a field one type and one set of values in every event that has it', () => {
    for (const type of AGENT_EVENT_TYPES) {
      for (const entry of eventFields(type)) {
        const named = fieldNamed(entry.name);
        expect(named?.type).toBe(entry.type);
        expect(named?.values).toEqual(entry.values);
      }
    }
  });

  it('offers no placeholder for a field only a condition tests', () => {
    expect(eventFields(REVIEW).some((entry) => entry.name === 'actor.association')).toBe(true);
    expect(placeable([REVIEW]).map((entry) => entry.name)).not.toContain('actor.association');
    expect(placeable(['webhook.received']).map((entry) => entry.name)).not.toContain('bytes');
    // To placeholders a condition-only field is a name the catalog does not know: left as
    // written, neither refused nor filled in with nothing.
    expect(providerFields('webhook').map((entry) => entry.name)).not.toContain('bytes');
    expect(providerFields('github').map((entry) => entry.name)).not.toContain('actor.association');
    expect(refusedPlaceholders('Team {{team}}', 'linear')).toEqual([]);
    expect(refusedPlaceholders('Title {{title}}', 'linear')).toEqual(['title']);
  });

  it('gives each type of field ops that suit it', () => {
    expect(CONDITION_OPS.boolean).not.toContain('contains');
    expect(CONDITION_OPS['string[]']).not.toContain('is');
    expect(CONDITION_OPS.number).toContain('gt');
    expect(CONDITION_OPS.string).not.toContain('gt');
  });

  it('takes the fields several event types have, each once, in catalog order', () => {
    const names = testable([CHECKS, REVIEW]).map((entry) => entry.name);
    expect(names).toContain('check.conclusion');
    expect(names).toContain('review.state');
    expect(new Set(names).size).toBe(names.length);
    expect(testable(['not.an.event'])).toEqual([]);
  });
});

describe('globMatches', () => {
  it.each([
    ['release/*', 'release/1.2', true],
    ['release/*', 'release/', true],
    ['release/*', 'main', false],
    ['*-agent', 'needs-agent', true],
    ['*agent*', 'agent', true],
    ['a*b*c', 'abc', true],
    ['a*b*c', 'aXbYc', true],
    ['a*b*c', 'acb', false],
    ['a*a', 'a', false],
    ['*', '', true],
    ['', '', true],
    ['exact', 'exact', true],
    ['exact', 'exactly', false],
    ['a.b', 'axb', false],
    ['(x+)+', '(x+)+', true],
  ])('%s against %s is %s', (pattern, value, expected) => {
    expect(globMatches(pattern, value)).toBe(expected);
  });

  it('stays fast on a pattern built to backtrack', () => {
    const value = 'a'.repeat(20_000);
    const started = Date.now();
    expect(globMatches(`${'*a'.repeat(50)}b`, value)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('ruleHolds', () => {
  const rule = (field: string, op: SubscriptionRule['op'], value?: unknown) =>
    ({ field, op, ...(value !== undefined && { value }) }) as SubscriptionRule;

  it('compares names without case where the provider does, and exactly where it does not', () => {
    expect(ruleHolds(rule('repo', 'is', 'Example-Org/Widgets'), 'example-org/widgets')).toBe(true);
    expect(ruleHolds(rule('base', 'is', 'Main'), 'main')).toBe(false);
    expect(ruleHolds(rule('base', 'is_not', 'Main'), 'main')).toBe(true);
    expect(ruleHolds(rule('actor', 'in', ['Bot', 'DEPENDABOT']), 'dependabot')).toBe(true);
    expect(ruleHolds(rule('actor', 'not_in', ['Bot', 'DEPENDABOT']), 'dependabot')).toBe(false);
  });

  it('finds text anywhere, ignoring case', () => {
    expect(ruleHolds(rule('title', 'contains', 'wip'), 'WIP: add caching')).toBe(true);
    expect(ruleHolds(rule('title', 'not_contains', 'wip'), 'Add caching')).toBe(true);
    expect(ruleHolds(rule('title', 'like', 'WIP:*'), 'WIP: add caching')).toBe(true);
    expect(ruleHolds(rule('title', 'like', 'wip:*'), 'WIP: add caching')).toBe(false);
  });

  it('tests a list by its entries', () => {
    const labels = ['needs-agent', 'Backend'];
    expect(ruleHolds(rule('labels', 'contains', 'backend'), labels)).toBe(true);
    expect(ruleHolds(rule('labels', 'not_contains', 'frontend'), labels)).toBe(true);
    expect(ruleHolds(rule('labels', 'not_contains', 'NEEDS-AGENT'), labels)).toBe(false);
    expect(ruleHolds(rule('labels', 'like', 'needs-*'), labels)).toBe(true);
  });

  it('compares numbers and booleans', () => {
    expect(ruleHolds(rule('number', 'gt', 10), 42)).toBe(true);
    expect(ruleHolds(rule('number', 'lt', 10), 42)).toBe(false);
    expect(ruleHolds(rule('number', 'is', 42), 42)).toBe(true);
    expect(ruleHolds(rule('number', 'is_not', 42), 42)).toBe(false);
    expect(ruleHolds(rule('bot', 'is', false), false)).toBe(true);
    expect(ruleHolds(rule('bot', 'is', false), true)).toBe(false);
  });

  it('holds no rule but `missing` for a field the event does not fill, and counts an empty list as missing', () => {
    for (const op of ['is', 'is_not', 'not_in', 'not_contains', 'exists'] as const) {
      expect(ruleHolds(rule('base', op, op === 'not_in' ? ['x'] : 'x'), undefined)).toBe(false);
    }
    expect(ruleHolds(rule('base', 'missing'), undefined)).toBe(true);
    expect(ruleHolds(rule('base', 'exists'), 'main')).toBe(true);
    expect(ruleHolds(rule('base', 'missing'), 'main')).toBe(false);
    expect(ruleHolds(rule('labels', 'missing'), [])).toBe(true);
    expect(ruleHolds(rule('labels', 'exists'), [])).toBe(false);
  });
});

describe('failedRule', () => {
  const when = (match: 'all' | 'any', rules: SubscriptionRule[]): SubscriptionWhen => ({
    match,
    rules,
  });
  const values = { repo: 'example-org/widgets', 'review.state': 'approved', labels: ['ok'] };

  it('passes an event when there are no conditions', () => {
    expect(failedRule(undefined, REVIEW, values)).toBeNull();
  });

  it('with `all`, names the first rule that does not hold', () => {
    const rules: SubscriptionRule[] = [
      { field: 'repo', op: 'is', value: 'example-org/widgets' },
      { field: 'review.state', op: 'is', value: 'changes_requested' },
      { field: 'labels', op: 'contains', value: 'nope' },
    ];
    expect(failedRule(when('all', rules), REVIEW, values)).toBe(1);
    expect(failedRule(when('all', rules.slice(0, 1)), REVIEW, values)).toBeNull();
  });

  it('with `any`, passes when one rule holds and names the first applied rule when none does', () => {
    const rules: SubscriptionRule[] = [
      { field: 'check.conclusion', op: 'is', value: 'failure' },
      { field: 'review.state', op: 'is', value: 'changes_requested' },
      { field: 'labels', op: 'contains', value: 'ok' },
    ];
    expect(failedRule(when('any', rules), REVIEW, values)).toBeNull();
    expect(failedRule(when('any', rules.slice(0, 2)), REVIEW, values)).toBe(1);
  });

  it('applies a rule only to event types that have its field', () => {
    const rules: SubscriptionRule[] = [{ field: 'check.conclusion', op: 'is', value: 'failure' }];
    expect(failedRule(when('all', rules), REVIEW, values)).toBeNull();
    expect(failedRule(when('any', rules), REVIEW, values)).toBeNull();
    expect(failedRule(when('all', rules), CHECKS, { 'check.conclusion': 'success' })).toBe(0);
    expect(failedRule(when('all', rules), CHECKS, { 'check.conclusion': 'failure' })).toBeNull();
  });
});

describe('the conditions a subscription stores', () => {
  const valid: SubscriptionWhen = {
    match: 'all',
    rules: [
      { field: 'labels', op: 'contains', value: 'needs-agent' },
      { field: 'bot', op: 'is', value: false },
      { field: 'number', op: 'gt', value: 5 },
      { field: 'actor', op: 'not_in', value: ['dependabot'] },
      { field: 'base', op: 'exists' },
      { field: 'actor.association', op: 'in', value: ['owner', 'member'] },
    ],
  };

  it('parses valid conditions as they are', () => {
    expect(subscriptionWhenSchema.parse(valid)).toEqual(valid);
  });

  it.each([
    ['an unknown field', { field: 'payload.anything', op: 'is', value: 'x' }],
    ['an op the field does not allow', { field: 'bot', op: 'contains', value: 'x' }],
    ['a value of the wrong kind', { field: 'number', op: 'gt', value: '5' }],
    ['a value for an op that takes none', { field: 'base', op: 'exists', value: 'x' }],
    ['one value for an op that takes a list', { field: 'actor', op: 'in', value: 'x' }],
    ['no value for an op that takes one', { field: 'actor', op: 'is' }],
    ['an empty list', { field: 'actor', op: 'in', value: [] }],
    ['an unknown key', { field: 'actor', op: 'is', value: 'x', extra: 1 }],
  ])('refuses %s', (_label, rule) => {
    expect(subscriptionWhenSchema.safeParse({ match: 'all', rules: [rule] }).success).toBe(false);
  });

  it('refuses no rules, too many, and an unknown match', () => {
    expect(subscriptionWhenSchema.safeParse({ match: 'all', rules: [] }).success).toBe(false);
    const many = Array.from({ length: SUBSCRIPTION_RULES_MAX + 1 }, () => valid.rules[0]);
    expect(subscriptionWhenSchema.safeParse({ match: 'all', rules: many }).success).toBe(false);
    expect(subscriptionWhenSchema.safeParse({ ...valid, match: 'some' }).success).toBe(false);
  });

  it('fits the events it listens for only when each rule is on a field one of them has', () => {
    expect(whenFits(valid, [REVIEW])).toBe(true);
    const checks: SubscriptionWhen = {
      match: 'all',
      rules: [{ field: 'check.conclusion', op: 'is', value: 'failure' }],
    };
    expect(whenFits(checks, [REVIEW])).toBe(false);
    expect(whenFits(checks, [REVIEW, CHECKS])).toBe(true);
    expect(whenFits(checks, ['webhook.received'])).toBe(false);
  });

  it('fits at most the deployment’s number of rules', () => {
    expect(whenFits(valid, [REVIEW], valid.rules.length)).toBe(true);
    expect(whenFits(valid, [REVIEW], valid.rules.length - 1)).toBe(false);
    expect(whenFits(valid, [REVIEW], 10_000)).toBe(true);
  });

  it('checks a rule against its field by type', () => {
    expect(ruleFits({ field: 'review.state', op: 'in', value: ['approved'] })).toBe(true);
    expect(ruleFits({ field: 'review.state', op: 'like', value: 'appr*' })).toBe(false);
    expect(ruleFits({ field: 'outcome', op: 'is', value: 'merged' })).toBe(true);
  });
});
