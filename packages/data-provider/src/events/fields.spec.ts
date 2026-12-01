import {
  refusedPlaceholders,
  providerFields,
  EVENT_FIELDS,
  placeholders,
  eventFields,
  placeable,
} from './fields';
import { AGENT_EVENT_TYPES } from '../types/eventTypes';

describe('the event field catalog', () => {
  it('lists fields for every event type, each name once, with values for an enum', () => {
    for (const type of AGENT_EVENT_TYPES) {
      const fields = EVENT_FIELDS[type];
      expect(fields.length).toBeGreaterThan(0);
      const names = fields.map((entry) => entry.name);
      expect(new Set(names).size).toBe(names.length);
      for (const entry of fields) {
        expect(entry.name).toMatch(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/);
        if (entry.type === 'enum') expect(entry.values?.length).toBeGreaterThan(0);
      }
    }
    expect(eventFields('github.unknown.thing')).toEqual([]);
  });

  it("gives a field one safety class across a provider's events", () => {
    for (const provider of ['github', 'linear', 'webhook']) {
      const safety = new Map<string, string>();
      for (const type of AGENT_EVENT_TYPES.filter((t) => t.startsWith(`${provider}.`)))
        for (const entry of eventFields(type)) {
          expect(safety.get(entry.name) ?? entry.safety).toBe(entry.safety);
          safety.set(entry.name, entry.safety);
        }
    }
  });

  it('classes what people write as text, and ids, logins and links as safe', () => {
    const github = new Map(providerFields('github').map((entry) => [entry.name, entry.safety]));
    expect(github.get('repo')).toBe('safe');
    expect(github.get('actor')).toBe('safe');
    expect(github.get('url')).toBe('safe');
    expect(github.get('title')).toBe('text');
    expect(github.get('body')).toBe('text');
    expect(github.get('labels')).toBe('text');
    const linear = new Map(providerFields('linear').map((entry) => [entry.name, entry.safety]));
    expect(linear.get('identifier')).toBe('safe');
    expect(linear.get('actor')).toBe('text');
    expect(linear.get('state')).toBe('text');
  });
});

describe('placeholders', () => {
  it('reads each field name once, spaces inside the braces allowed', () => {
    expect(
      placeholders('{{repo}} {{ number }} {{repo}} {{review.state}} {{Bad}} {{a..b}} {x}'),
    ).toEqual(['repo', 'number', 'review.state']);
    expect(placeholders('nothing here')).toEqual([]);
  });

  it('offers the safe fields the chosen events fill in, each once, and none for no events', () => {
    const review = placeable(['github.pull_request_review.submitted']).map((entry) => entry.name);
    expect(review).toEqual([
      'repo',
      'number',
      'actor',
      'bot',
      'url',
      'base',
      'sha',
      'review.state',
    ]);
    const both = placeable([
      'github.pull_request_review.submitted',
      'github.check_suite.completed',
    ]).map((entry) => entry.name);
    expect(both).toContain('check.conclusion');
    expect(both.filter((name) => name === 'repo')).toHaveLength(1);
    expect(placeable([])).toEqual([]);
    expect(placeable(['webhook.received']).map((entry) => entry.name)).toEqual(['type']);
  });

  it("refuses a provider's text fields, and leaves names it does not know alone", () => {
    expect(refusedPlaceholders('{{title}} {{repo}} {{body}} {{nonsense}}', 'github')).toEqual([
      'title',
      'body',
    ]);
    expect(refusedPlaceholders('{{actor}}', 'github')).toEqual([]);
    expect(refusedPlaceholders('{{actor}} {{identifier}}', 'linear')).toEqual(['actor']);
    expect(refusedPlaceholders('{{body}} {{type}}', 'webhook')).toEqual(['body']);
  });
});
